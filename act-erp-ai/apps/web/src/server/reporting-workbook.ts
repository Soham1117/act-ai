import { parseDateOnly } from "@/lib/time-rules";

export function reportingDateRange(input: { from: string; to: string }) {
  const from = parseDateOnly(input.from);
  const to = parseDateOnly(input.to);
  if (!from || !to || from > to || to.getTime() - from.getTime() >= 31 * 86_400_000) return null;
  return { from, to };
}

export function workbookResponse(workbook: Buffer | null, filename: string) {
  if (!workbook) return new Response(null, { status: 204 });
  const asciiFilename = filename.replace(/[^A-Za-z0-9._-]/g, "_");
  return new Response(new Uint8Array(workbook), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    },
  });
}

/** Read a bounded JSON body. The default 1 KiB fits single-record commands; pass a larger cap (max 64 KiB) for bulk input. */
export async function readExportInput(request: Request, maxBytes = 1024) {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let body = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(body + decoder.decode());
      size += value.length;
      if (size > Math.min(maxBytes, 65_536)) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}
