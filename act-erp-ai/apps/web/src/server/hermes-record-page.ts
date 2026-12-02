export const recordPageSize = 50;

export function recordPageQuery(request: Request) {
  const params = new URL(request.url).searchParams;
  const after = params.get("after");
  if (after !== null && !validRecordId(after)) return null;
  return { employeeId: params.get("employeeId"), after };
}

export function validRecordId(value: string | null): value is string {
  return value !== null && /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

export function recordPage<T extends { id: string }>(rows: T[]) {
  const records = rows.slice(0, recordPageSize);
  return {
    records,
    nextCursor: rows.length > recordPageSize ? records[recordPageSize - 1].id : null,
  };
}
