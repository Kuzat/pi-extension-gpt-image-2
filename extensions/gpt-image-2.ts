import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "typebox";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const API_URL = "https://api.openai.com/v1/images/generations";
const execFileAsync = promisify(execFile);

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function extForFormat(format?: string) {
  const normalized = format?.toLowerCase();
  if (normalized === "jpeg") return ".jpg";
  if (normalized === "webp") return ".webp";
  return ".png";
}

function cleanPayload(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null));
}

async function openImage(pathToOpen: string) {
  if (process.platform === "darwin") {
    await execFileAsync("open", [pathToOpen]);
    return;
  }
  if (process.platform === "linux") {
    await execFileAsync("xdg-open", [pathToOpen]);
    return;
  }
  if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", pathToOpen]);
    return;
  }
  throw new Error(`Unsupported platform for auto-open: ${process.platform}`);
}

async function bytesFromImageItem(item: any, signal: AbortSignal): Promise<Buffer> {
  if (item?.b64_json) return Buffer.from(item.b64_json, "base64");
  if (item?.url) {
    const res = await fetch(item.url, { signal });
    if (!res.ok) throw new Error(`Failed to download generated image: HTTP ${res.status} ${await res.text()}`);
    return Buffer.from(await res.arrayBuffer());
  }
  throw new Error("OpenAI response image item had neither b64_json nor url");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "gpt_image_2_generate",
    label: "GPT Image 2",
    description: "Generate image files using OpenAI's GPT Image 2 model. Reads OPENAI_API_KEY from the pi process environment; the API key is never requested from or shown to the model.",
    promptSnippet: "Generate images with OpenAI GPT Image 2 and save them as local files.",
    promptGuidelines: [
      "Use gpt_image_2_generate when the user asks to generate, create, render, or iterate on an image with OpenAI GPT Image 2.",
      "Before calling gpt_image_2_generate, ask for missing visual requirements only if the prompt, style, or output size is ambiguous.",
      "If the user explicitly asks to open/view the generated image, call this tool with openAfterGenerate=true so it opens automatically.",
      "If the user did not explicitly ask to open/view the generated image, after generation ask a follow-up question asking whether they want you to open it.",
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: "Detailed image prompt." }),
      outputDirectory: Type.Optional(Type.String({ description: "Directory for output files. Defaults to ./generated-images in the current pi working directory." })),
      fileBaseName: Type.Optional(Type.String({ description: "Base file name without extension. Defaults to gpt-image-2-<timestamp>." })),
      n: Type.Optional(Type.Number({ description: "Number of images to generate. Defaults to 1." })),
      size: Type.Optional(Type.String({ description: "Image size supported by the model, e.g. 1024x1024, 1536x1024, 1024x1536, or auto." })),
      quality: Type.Optional(Type.String({ description: "Quality supported by the model, e.g. low, medium, high, or auto." })),
      background: Type.Optional(Type.String({ description: "Background option if supported, e.g. transparent, opaque, or auto." })),
      outputFormat: Type.Optional(Type.String({ description: "Output format if supported, e.g. png, jpeg, or webp." })),
      outputCompression: Type.Optional(Type.Number({ description: "Compression 0-100 if supported for jpeg/webp." })),
      moderation: Type.Optional(Type.String({ description: "Moderation setting if supported." })),
      user: Type.Optional(Type.String({ description: "Stable end-user identifier for abuse monitoring." })),
      openAfterGenerate: Type.Optional(Type.Boolean({ description: "If true, open the first generated image after saving it (macOS: open, Linux: xdg-open, Windows: start)." })),
      extra: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Additional OpenAI Images API request fields." })),
    }),
    async execute(_toolCallId, params: any, signal, onUpdate) {
      const apiKey = process.env.OPENAI_API_KEY;
      if (!apiKey) {
        return {
          content: [{ type: "text", text: "OPENAI_API_KEY is not set for the pi process. Start pi with it exported, e.g. `export OPENAI_API_KEY=... && pi`, or put it in a local env loader such as direnv." }],
          details: { missingEnv: "OPENAI_API_KEY" },
        };
      }

      const n = params.n ?? 1;
      const payload = cleanPayload({
        model: "gpt-image-2",
        prompt: params.prompt,
        n,
        size: params.size,
        quality: params.quality,
        background: params.background,
        output_format: params.outputFormat,
        output_compression: params.outputCompression,
        moderation: params.moderation,
        user: params.user,
        ...(params.extra ?? {}),
      });

      onUpdate?.({ content: [{ type: "text", text: "Calling OpenAI GPT Image 2..." }] });

      const res = await fetch(API_URL, {
        method: "POST",
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const body = await res.text();
        return {
          content: [{ type: "text", text: `OpenAI image generation failed: HTTP ${res.status}\n${body}` }],
          details: { status: res.status, body },
        };
      }

      const json: any = await res.json();
      const images = Array.isArray(json.data) ? json.data : [];
      if (images.length === 0) throw new Error("OpenAI response did not contain image data");

      const outputDir = path.resolve(process.cwd(), params.outputDirectory ?? "generated-images");
      await mkdir(outputDir, { recursive: true });

      const baseName = (params.fileBaseName ?? `gpt-image-2-${timestamp()}`).replace(/[^a-zA-Z0-9._-]/g, "-");
      const ext = extForFormat(params.outputFormat);
      const paths: string[] = [];

      for (let i = 0; i < images.length; i++) {
        const imageBytes = await bytesFromImageItem(images[i], signal);
        const suffix = images.length > 1 ? `-${i + 1}` : "";
        const filePath = path.join(outputDir, `${baseName}${suffix}${ext}`);
        await writeFile(filePath, imageBytes);
        paths.push(filePath);
      }

      const responsePath = path.join(outputDir, `${baseName}.response.json`);
      await writeFile(responsePath, JSON.stringify(json, null, 2));

      let openedPath: string | undefined;
      let openError: string | undefined;
      if (params.openAfterGenerate === true && paths.length > 0) {
        try {
          await openImage(paths[0]);
          openedPath = paths[0];
        } catch (err: any) {
          openError = err?.message ?? String(err);
        }
      }

      const openStatus = openedPath
        ? `\n\nOpened: ${openedPath}`
        : openError
          ? `\n\nTried to open image but failed: ${openError}`
          : "";

      return {
        content: [{ type: "text", text: `Generated ${paths.length} image(s):\n${paths.join("\n")}\n\nRaw response: ${responsePath}${openStatus}` }],
        details: { paths, responsePath, openedPath, openError, request: { ...payload, prompt: params.prompt } },
      };
    },
  });
}
