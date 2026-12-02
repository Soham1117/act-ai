import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/employee-documents/[id]/file/route";
import { db } from "@/lib/db";
import { getObjectStream } from "@/lib/storage";
import { UPLOAD_SPECS } from "@/lib/upload-validation";

vi.mock("@/lib/db", () => ({
  db: {
    document: { findFirst: vi.fn() },
    auditLog: { create: vi.fn() },
  },
}));
vi.mock("@/lib/storage", () => ({ getObjectStream: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({ rateLimited: () => false }));

const token = "d".repeat(43);
const document = {
  title: "Employee Handbook",
  fileName: "_shared/test.pdf",
  fileType: "application/pdf",
};
const foundDocument = document as Awaited<ReturnType<typeof db.document.findFirst>>;
const fixture = new TextEncoder().encode("%PDF-1.7\nsynthetic fixture\n%%EOF");

function grant(scope = "employee-documents:download") {
  vi.stubEnv("PERSONA_HERMES_CREDENTIALS", JSON.stringify([{
    id: "employee-files-test",
    sha256: createHash("sha256").update(token).digest("hex"),
    expiresAt: "2099-01-01T00:00:00Z",
    scopes: [scope],
  }]));
}

function get(query = "?employeeId=employee-1", id = "doc-1", auth = true) {
  return GET(new Request(`https://persona.test/api/v1/employee-documents/${id}/file${query}`, {
    headers: auth ? { Authorization: `Bearer ${token}` } : undefined,
  }), { params: Promise.resolve({ id }) });
}

function stored(bytes: Uint8Array = fixture, contentLength: number | undefined = bytes.length) {
  return {
    contentType: "application/pdf",
    contentLength,
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 5));
        controller.enqueue(bytes.subarray(5));
        controller.close();
      },
    }),
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  grant();
});
afterEach(() => vi.unstubAllEnvs());

describe("employee document download", () => {
  it("requires the separate file scope before looking up a document", async () => {
    grant("employee-documents:read");
    expect((await get()).status).toBe(403);
    expect((await get(undefined, undefined, false)).status).toBe(401);
    expect(db.document.findFirst).not.toHaveBeenCalled();
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it.each(["", "?employeeId=%00", "?employeeId=employee-1&employeeId=employee-2"])(
    "requires one valid employee ID (%s)",
    async (query) => {
      expect((await get(query)).status).toBe(400);
      expect(db.document.findFirst).not.toHaveBeenCalled();
    },
  );

  it("matches the owner and company document class before accessing storage", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValueOnce(null);
    const response = await get("?employeeId=unrelated-employee");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(db.document.findFirst).toHaveBeenCalledWith({
      where: { id: "doc-1", employeeId: "unrelated-employee", documentType: "COMPANY" },
      select: { title: true, fileName: true, fileType: true },
    });
    expect(getObjectStream).not.toHaveBeenCalled();
  });

  it("returns a hardened attachment only after the download audit persists", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValueOnce(foundDocument);
    vi.mocked(getObjectStream).mockResolvedValueOnce(stored());
    let finishAudit: () => void = () => {};
    const auditWait = new Promise<void>((resolve) => { finishAudit = resolve; });
    vi.mocked(db.auditLog.create).mockReturnValueOnce(auditWait as unknown as ReturnType<typeof db.auditLog.create>);
    const onResponse = vi.fn();
    const pending = get("?employeeId=employee-1&download=0").then((r) => { onResponse(); return r; });
    await vi.waitFor(() => expect(db.auditLog.create).toHaveBeenCalledTimes(1));
    expect(onResponse).not.toHaveBeenCalled();
    finishAudit();
    const response = await pending;

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment; filename="Employee Handbook\.pdf"/);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(await response.arrayBuffer()).toEqual(new Uint8Array(fixture).buffer);
    expect(getObjectStream).toHaveBeenCalledWith("documents/_shared/test.pdf");
    expect(db.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        action: "hermes.employee-documents:download",
        resource: "Document:doc-1",
        diff: expect.objectContaining({ employeeId: "employee-1", status: 200, sizeBytes: fixture.length }),
      }),
    }));
  });

  it("declines corrupt content, wrong sizes, and storage failures without returning file bytes", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValue(foundDocument);
    vi.mocked(getObjectStream)
      .mockResolvedValueOnce(stored(new TextEncoder().encode("bad")))
      .mockResolvedValueOnce(stored(fixture, UPLOAD_SPECS.document.maxBytes + 1))
      .mockResolvedValueOnce(stored(fixture, fixture.length - 1))
      .mockResolvedValueOnce(stored(fixture, fixture.length + 1))
      .mockRejectedValueOnce(new Error("Missing object details"));
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await get();
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "The employee document file could not be verified." });
    }
  });

  it("caps an object whose storage response omitted its length", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValueOnce(foundDocument);
    const cancel = vi.fn();
    const chunk = new Uint8Array(1024 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(chunk); },
      cancel,
    });
    vi.mocked(getObjectStream).mockResolvedValueOnce({ stream, contentType: "application/pdf", contentLength: undefined });
    expect((await get()).status).toBe(502);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["another-employee/test.pdf", "employee-1/../test.pdf", "employee-1/..", "employee-1/test\\name.pdf", "_shared/test\u0000.pdf"])(
    "declines an invalid stored namespace or filename (%s)",
    async (fileName) => {
      vi.mocked(db.document.findFirst).mockResolvedValueOnce({ ...foundDocument!, fileName });
      expect((await get()).status).toBe(502);
      expect(getObjectStream).not.toHaveBeenCalled();
    },
  );

  it("accepts the specified employee's single-file namespace", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValueOnce({
      ...foundDocument!,
      fileName: "employee-1/1790000000000-New Policy.pdf",
    });
    vi.mocked(getObjectStream).mockResolvedValueOnce(stored());
    expect((await get()).status).toBe(200);
    expect(getObjectStream).toHaveBeenCalledWith("documents/employee-1/1790000000000-New Policy.pdf");
  });

  it("withholds the body and attachment headers on audit failure", async () => {
    vi.mocked(db.document.findFirst).mockResolvedValueOnce(foundDocument);
    vi.mocked(getObjectStream).mockResolvedValueOnce(stored());
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    vi.mocked(db.auditLog.create).mockRejectedValueOnce(new Error("audit unavailable"));
    const response = await get();
    expect(response.status).toBe(503);
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.text()).toBe("");
  });
});
