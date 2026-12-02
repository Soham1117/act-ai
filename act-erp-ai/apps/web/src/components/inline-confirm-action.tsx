"use client";

import { useId, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverClose, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

/** Anchors confirmation to its action without expanding the surrounding row. */
export function InlineConfirmAction({
  label,
  message,
  cancelLabel,
  onConfirm,
  children,
  variant = "ghost",
  className,
}: {
  label: string;
  message: string;
  cancelLabel: string;
  onConfirm: () => Promise<boolean>;
  children: React.ReactNode;
  variant?: React.ComponentProps<typeof Button>["variant"];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const id = useId();
  return (
    <Popover open={open} onOpenChange={(next) => { if (!pending) setOpen(next); }}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={variant}
          className={className ?? "min-h-11 md:min-h-9"}
          aria-label={label}
          disabled={pending}
        >
          {children}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        aria-describedby={id}
        aria-busy={pending}
        align="end"
        sideOffset={8}
        collisionPadding={12}
        onEscapeKeyDown={(event) => { if (pending) event.preventDefault(); }}
        onInteractOutside={(event) => { if (pending) event.preventDefault(); }}
        className="max-h-[var(--radix-popover-content-available-height)] w-[min(22rem,var(--radix-popover-content-available-width))] space-y-3 overflow-y-auto overscroll-contain whitespace-normal text-left motion-reduce:animate-none"
      >
        <p id={id} className="break-words text-sm">{message}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <PopoverClose asChild>
            <Button type="button" variant="outline" className="min-h-11" disabled={pending}>
              {cancelLabel}
            </Button>
          </PopoverClose>
          <Button
            type="button"
            variant="destructive"
            className="min-h-11"
            disabled={pending}
            onClick={() => {
              startTransition(async () => {
                if (await onConfirm()) setOpen(false);
              });
            }}
          >
            {label}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
