"use client";

import { useId, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { formatBusinessTime } from "@/lib/format";

type Side = "in" | "out";

type Props = {
  type: "employee" | "contract";
  entryId: string;
  hasIn: boolean;
  hasOut: boolean;
  /** "KIOSK" when the punch came from a kiosk. Anything else shows nothing. */
  source?: string | null;
  /** ISO strings, shown under the large photos. */
  clockIn?: string | null;
  clockOut?: string | null;
  /** Show only the clock-in thumbnail (for example the On site list). */
  inOnly?: boolean;
};

/** Matches the S3 lifecycle rule on the kiosk-photos/ prefix (expire after 30 days). */
const PHOTO_RETENTION_DAYS = 30;

function isExpired(iso: string | null | undefined) {
  if (!iso) return false;
  return Date.now() - new Date(iso).getTime() > PHOTO_RETENTION_DAYS * 24 * 60 * 60 * 1000;
}

function photoUrl(type: Props["type"], id: string, side: Side) {
  return `/api/punch-photo?type=${type}&id=${encodeURIComponent(id)}&side=${side}`;
}

export function PunchPhotos({
  type,
  entryId,
  hasIn,
  hasOut,
  source,
  clockIn,
  clockOut,
  inOnly = false,
}: Props) {
  const [failed, setFailed] = useState<Record<Side, boolean>>({ in: false, out: false });
  const titleId = useId();
  const fromKiosk = source === "KIOSK";
  const sides: Side[] = inOnly ? ["in"] : ["in", "out"];
  const timeOf = (s: Side) => (s === "in" ? clockIn : clockOut);
  // Stored but deleted from S3 by the 30-day rule (or the load failed).
  const gone = (s: Side) => isExpired(timeOf(s)) || failed[s];
  const has = (s: Side) => (s === "in" ? hasIn : hasOut) && !gone(s);
  const markFailed = (s: Side) => setFailed((f) => (f[s] ? f : { ...f, [s]: true }));
  // If the image already failed before React hydrated, onError never fires.
  // Check the element once it is attached.
  const checkLoaded = (s: Side) => (el: HTMLImageElement | null) => {
    if (el && el.complete && el.naturalWidth === 0) queueMicrotask(() => markFailed(s));
  };

  if (!hasIn && !hasOut && !fromKiosk) return null;

  const available = sides.filter(has);
  const previewSides = sides.filter((s) => s === "in" || clockOut || hasOut);

  return (
    <Popover>
      <div className="flex min-w-0 flex-wrap items-center gap-1 whitespace-normal">
        {available.length > 0 && (
          <PopoverTrigger asChild>
            <button
              type="button"
              title={available[0] === "in" ? "Clock in photo" : "Clock out photo"}
              aria-label="View punch photos"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1 rounded-md p-0.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9 md:min-w-9"
            >
              {available.map((s) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={s}
                  src={photoUrl(type, entryId, s)}
                  alt={s === "in" ? "Clock in" : "Clock out"}
                  width={32}
                  height={32}
                  loading="lazy"
                  onError={() => markFailed(s)}
                  ref={checkLoaded(s)}
                  className="size-8 rounded border bg-muted object-cover"
                />
              ))}
            </button>
          </PopoverTrigger>
        )}
        {sides.map((s) => {
          const stored = s === "in" ? hasIn : hasOut;
          const status = stored && gone(s)
            ? "Photo expired"
            : !stored && fromKiosk && (s === "in" || clockOut)
              ? "No photo"
              : null;
          return status && (
            <Badge key={s} variant="outline" className="text-[10px] font-normal text-muted-foreground">
              {status}{inOnly ? "" : s === "in" ? " (in)" : " (out)"}
            </Badge>
          );
        })}
      </div>
      <PopoverContent
        aria-labelledby={titleId}
        align="end"
        sideOffset={8}
        collisionPadding={12}
        className="max-h-[var(--radix-popover-content-available-height)] w-[min(32rem,var(--radix-popover-content-available-width))] space-y-3 overflow-y-auto overscroll-contain whitespace-normal text-left motion-reduce:animate-none"
      >
        <p id={titleId} className="text-sm font-semibold">Punch photos</p>
        <div className={previewSides.length === 2 ? "grid grid-cols-2 gap-3" : "max-w-64"}>
          {previewSides.map((s) => {
            const t = timeOf(s);
            const label = s === "in" ? "Clock in" : "Clock out";
            return (
              <figure key={s} className="min-w-0 space-y-2">
                <figcaption className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm font-medium">
                  <span>{label}</span>
                  {t && (
                    <span className="whitespace-nowrap font-mono text-xs font-normal text-muted-foreground">
                      {formatBusinessTime(t)}
                    </span>
                  )}
                </figcaption>
                {has(s) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={photoUrl(type, entryId, s)}
                    alt={label}
                    width={320}
                    height={240}
                    onError={() => markFailed(s)}
                    ref={checkLoaded(s)}
                    className="aspect-[4/3] w-full rounded-md border bg-muted object-contain"
                  />
                ) : (
                  <div className="grid aspect-[4/3] w-full place-items-center rounded-md border bg-muted p-2 text-center text-xs text-muted-foreground">
                    {(s === "in" ? hasIn : hasOut) ? "Photo expired (kept 30 days)" : "No photo"}
                  </div>
                )}
              </figure>
            );
          })}
        </div>
        <PopoverClose asChild>
          <Button type="button" variant="outline" className="min-h-11 md:min-h-9">
            Close
          </Button>
        </PopoverClose>
      </PopoverContent>
    </Popover>
  );
}
