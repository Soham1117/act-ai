import { assertRevision, hermesIdempotentWrite, HermesWriteError } from "@/server/hermes-employees-write";
import { jobCodeActivateInput } from "@/server/hermes-employees-schemas";
import { hermesReporting } from "@/server/hermes-reporting";
import { setJobCodeActiveInTx } from "@/server/employee-catalog";

export function POST(request: Request) {
  return hermesReporting(request, "job-codes:activate", (context) =>
    hermesIdempotentWrite(request, context, {
      scope: "job-codes:activate", resourceType: "JobCode", schema: jobCodeActivateInput, paths: ["/admin/job-codes"],
      async run(tx, { id, expectedUpdatedAt }) {
        const jc = await tx.jobCode.findUnique({ where: { id } });
        if (!jc) throw new HermesWriteError("That job code no longer exists.", 404);
        assertRevision(new Date(expectedUpdatedAt), jc.updatedAt, "job code");
        const updatedAt = jc.isActive ? jc.updatedAt : (await setJobCodeActiveInTx(tx, jc, true)).updated.updatedAt;
        return { body: { id, updatedAt }, target: `JobCode:${id}`, audit: { code: jc.code, isActive: true } };
      },
    }));
}
