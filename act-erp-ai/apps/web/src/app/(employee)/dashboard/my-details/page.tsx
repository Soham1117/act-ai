import Image from "next/image";
import { notFound } from "next/navigation";
import { db } from "@/lib/db";
import { readEmployeePrivateDetails } from "@/server/employee-private-data";
import { requireUser } from "@/lib/auth";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { formatPhone, getAvatarUrl, formatSSNLast4 } from "@/lib/format";
import { getDepartmentConfig } from "@/lib/departments";
import { getPortalLanguage } from "@/lib/portal-i18n/server";
import { MobileTabsList } from "@/components/mobile";

export async function generateMetadata() {
  const { t } = await getPortalLanguage();
  return { title: t("account.details.title") };
}

export default async function MyDetailsPage() {
  const user = await requireUser();
  const { t, enumLabel, formatCurrency, formatDateOnly } = await getPortalLanguage();
  if (!user.employeeId) notFound();

  const storedEmployee = await db.employee
    .findUnique({
      where: { id: user.employeeId },
      include: {
        department: true,
        supervisor: true,
        primaryJobCode: true,
        jobCodes: { include: { jobCode: true } },
      },
    })
    .catch(() => null);

  if (!storedEmployee) notFound();
  const employee = await readEmployeePrivateDetails(storedEmployee);

  const avatar = employee.profilePic ?? getAvatarUrl(employee.email);
  const deptCfg = employee.department
    ? getDepartmentConfig(employee.department.name)
    : null;
  const DeptIcon = deptCfg?.icon;

  return (
    <div className="grid min-w-0 gap-6 lg:grid-cols-[280px_minmax(0,1fr)]">
      {/* Identity only — email / phone / address live under Basic info & Work. */}
      <Card className="h-fit lg:sticky lg:top-16">
        <CardContent className="flex flex-col items-center gap-3 p-6 text-center">
          <div className="relative h-24 w-24 overflow-hidden rounded-full border bg-muted">
            <Image
              src={avatar}
              alt={employee.name}
              fill
              sizes="96px"
              className="object-cover"
              unoptimized
            />
          </div>
          <div className="w-full">
            <p className="break-words text-base font-semibold">{employee.name}</p>
            <p className="text-xs text-muted-foreground">{employee.employeeId}</p>
          </div>
          <Badge
            variant={
              employee.employmentStatus === "ACTIVE"
                ? "success"
                : employee.employmentStatus === "INACTIVE"
                  ? "secondary"
                : employee.employmentStatus === "ON_LEAVE"
                  ? "warning"
                  : "destructive"
            }
          >
            {enumLabel(employee.employmentStatus)}
          </Badge>
          {deptCfg && DeptIcon && (
            <span
              className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs ${deptCfg.bgColor} ${deptCfg.color}`}
            >
              <DeptIcon className="h-3 w-3" />
              {deptCfg.label}
            </span>
          )}
        </CardContent>
      </Card>

      <Tabs defaultValue="basic" className="min-w-0 space-y-4">
        <MobileTabsList>
          <TabsTrigger value="basic">{t("account.details.tab.basic")}</TabsTrigger>
          <TabsTrigger value="work">{t("account.details.tab.work")}</TabsTrigger>
        </MobileTabsList>

        <TabsContent value="basic" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">{t("account.details.personal")}</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
              <Field label={t("account.details.email")} value={employee.email} />
              <Field
                label={t("account.details.phone")}
                value={formatPhone(employee.phoneNumber)}
              />
              <Field
                label={t("account.details.gender")}
                value={enumLabel(employee.gender)}
              />
              <Field
                label={t("account.details.maritalStatus")}
                value={
                  employee.maritalStatus ? enumLabel(employee.maritalStatus) : undefined
                }
              />
              <Field
                label={t("account.details.dateOfBirth")}
                value={formatDateOnly(employee.dateOfBirth)}
              />
              <Field
                label={t("account.details.nationality")}
                value={employee.nationality}
              />
              <Field
                label={t("account.details.education")}
                value={employee.educationLevel}
              />
              <Field
                label={t("account.details.ssn")}
                value={formatSSNLast4(employee.ssnLast4)}
              />
              <Field
                label={t("account.details.address")}
                value={
                  [employee.address, employee.city, employee.state, employee.zipCode]
                    .filter(Boolean)
                    .join(", ") || "—"
                }
              />
              <Field
                label={t("account.details.emergencyContact")}
                value={employee.emergencyName}
              />
              <Field
                label={t("account.details.emergencyPhone")}
                value={formatPhone(employee.emergencyPhone)}
              />
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="work" className="space-y-4">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                {t("account.details.employment")}
              </CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
              <Field label={t("account.details.jobTitle")} value={employee.jobTitle} />
              <Field label={t("account.details.position")} value={employee.position} />
              <Field
                label={t("account.details.department")}
                value={employee.department?.name}
              />
              <Field
                label={t("account.details.supervisor")}
                value={employee.supervisor?.name}
              />
              <Field
                label={t("account.details.dateOfHire")}
                value={formatDateOnly(employee.dateOfHire)}
              />
              <Field
                label={t("account.details.employmentType")}
                value={enumLabel(employee.employmentType)}
              />
              <Field label={t("account.details.workEmail")} value={employee.workEmail} />
              <Field
                label={t("account.details.workPhone")}
                value={formatPhone(employee.workPhoneNumber)}
              />
              {employee.terminationDate && (
                <>
                  <Field
                    label={t("account.details.terminationDate")}
                    value={formatDateOnly(employee.terminationDate)}
                  />
                  <Field
                    label={t("account.details.terminationReason")}
                    value={employee.terminationReason}
                  />
                </>
              )}
              {employee.jobDescription && (
                <div className="sm:col-span-2">
                  <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
                    {t("account.details.jobDescription")}
                  </p>
                  <p className="mt-1 whitespace-pre-line text-sm">
                    {employee.jobDescription}
                  </p>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                {t("account.details.compensation")}
              </CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
              <Field
                label={t("account.details.compensationType")}
                value={enumLabel(employee.compensationType)}
              />
              <Field
                label={t("account.details.compensationValue")}
                value={
                  employee.compensationValue
                    ? formatCurrency(Number(employee.compensationValue.toString()))
                    : "—"
                }
              />
              <Field
                label={t("account.details.defaultHourlyRate")}
                value={t("account.details.hourlyRate", {
                  amount: formatCurrency(Number(employee.defaultHourlyRate.toString())),
                })}
              />
              <Field
                label={t("account.details.primaryJobCode")}
                value={
                  employee.primaryJobCode
                    ? `${employee.primaryJobCode.code} · ${employee.primaryJobCode.title}`
                    : "—"
                }
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                {t("account.details.jobCodeAssignments", {
                  count: employee.jobCodes.length,
                })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              {employee.jobCodes.length === 0 && (
                <p className="text-xs text-muted-foreground">
                  {t("account.details.noJobCodes")}
                </p>
              )}
              {employee.jobCodes.map((a) => (
                <div
                  key={a.id}
                  className="flex flex-col gap-2 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm">{a.jobCode.code}</span>
                      {a.isPrimary && (
                        <Badge variant="secondary" className="text-[10px]">
                          {t("account.details.primary")}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{a.jobCode.title}</p>
                  </div>
                  <span className="font-mono text-xs text-muted-foreground">
                    {a.assignedRate}
                  </span>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </p>
      <p className="mt-0.5 break-words text-sm">{value ?? "—"}</p>
    </div>
  );
}
