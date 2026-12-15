"use client";

/**
 * Anchored popover for choosing, uploading, and positioning the paper's logo.
 *
 * Unlike a blocking modal, this floats beside the masthead so every click on a
 * saved crest, size, or placement updates the real paper header live.
 *
 * Brand kit logos are seeded synchronously from `cachedBrandKit()` so opening
 * the picker never flashes a loading spinner once the editor has mounted; a
 * silent background refresh keeps it aligned with changes made in Settings.
 */

import * as React from "react";
import { Check, Image as ImageIcon, ImageUp, Trash2, Upload } from "lucide-react";

import { Popover, PopoverContent } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { resolveFigureSrc } from "@/features/editor/extensions/float-image";
import {
  cachedBrandKit,
  primeBrandHeader,
} from "@/features/editor/header/brand-header";
import { LOGO_HEIGHTS, type LogoAlign } from "@/features/editor/header/masthead";
import { type BrandAsset } from "@/lib/api/brand";
import { cn } from "@/lib/utils";

/** Printed heights; the width follows from the logo's shape. */
const SIZES: { label: string; short: string; height: number }[] = [
  { label: "Small", short: "S", height: LOGO_HEIGHTS.small },
  { label: "Medium", short: "M", height: LOGO_HEIGHTS.medium },
  { label: "Large", short: "L", height: LOGO_HEIGHTS.large },
];

const POSITIONS: { value: LogoAlign; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "left", label: "Left" },
  { value: "top", label: "Top" },
  { value: "right", label: "Right" },
];

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchor: Element | null;
  currentUrl: string;
  optimisticPreviewUrl: string | null;
  isUploading: boolean;
  height: number;
  align: LogoAlign;
  brandKitVersion: number;
  onChange: (patch: {
    logoUrl?: string;
    logoHeight?: number;
    logoAlign?: LogoAlign;
  }) => void;
  onUploadFile: (file: File) => void;
}

export function HeaderLogoPicker({
  open,
  onOpenChange,
  anchor,
  currentUrl,
  optimisticPreviewUrl,
  isUploading,
  height,
  align,
  brandKitVersion,
  onChange,
  onUploadFile,
}: Props) {
  const [logos, setLogos] = React.useState<BrandAsset[]>(
    () => cachedBrandKit()?.logos ?? [],
  );
  const [isLoading, setIsLoading] = React.useState(
    () => cachedBrandKit() === null,
  );
  const [failedImages, setFailedImages] = React.useState<Set<string>>(
    () => new Set(),
  );
  const [isDragging, setIsDragging] = React.useState(false);
  const dragDepthRef = React.useRef(0);
  const fileRef = React.useRef<HTMLInputElement | null>(null);

  // Sync immediately from cache whenever an upload finishes or the popover opens.
  React.useEffect(() => {
    const cached = cachedBrandKit();
    if (cached) {
      setLogos(cached.logos);
      setIsLoading(false);
    }
  }, [brandKitVersion, open]);

  // Silent background refresh on open — never blocks with a spinner when cached.
  React.useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const hasCache = cachedBrandKit() !== null;
    if (!hasCache) setIsLoading(true);

    void primeBrandHeader({ force: true })
      .then((kit) => {
        if (!cancelled && kit) {
          setLogos(kit.logos);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open]);

  // Allow pasting an image from the clipboard while the popover is open.
  React.useEffect(() => {
    if (!open) return;
    const handlePaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            onUploadFile(file);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [open, onUploadFile]);

  const hasActiveLogo = Boolean(optimisticPreviewUrl || currentUrl);

  const handleDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) onUploadFile(file);
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverContent
        anchor={anchor}
        side="bottom"
        align="start"
        sideOffset={8}
        className="w-[312px] p-3.5"
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold tracking-tight text-foreground">
            Institute logo
          </span>
          {hasActiveLogo ? (
            <button
              type="button"
              onClick={() => {
                onChange({ logoUrl: "" });
                onOpenChange(false);
              }}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 className="h-3 w-3" />
              Remove
            </button>
          ) : null}
        </div>

        {/* Live size & placement controls when a logo is on the paper */}
        {hasActiveLogo ? (
          <div className="mt-2.5 space-y-2 rounded-xl border border-border/70 bg-muted/25 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Size
              </span>
              <div className="inline-flex rounded-lg bg-background/80 p-0.5 ring-1 ring-border/70">
                {SIZES.map((size) => {
                  const active = height === size.height;
                  return (
                    <button
                      key={size.label}
                      type="button"
                      onClick={() => onChange({ logoHeight: size.height })}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                        active
                          ? "bg-primary text-primary-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {size.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">
                Place
              </span>
              <div className="inline-flex rounded-lg bg-background/80 p-0.5 ring-1 ring-border/70">
                {POSITIONS.map((position) => {
                  const active = align === position.value;
                  return (
                    <button
                      key={position.value}
                      type="button"
                      onClick={() => onChange({ logoAlign: position.value })}
                      className={cn(
                        "rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
                        active
                          ? "bg-primary text-primary-foreground shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {position.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {align === "auto" ? (
              <p className="text-[10.5px] leading-snug text-muted-foreground">
                Wide logos sit above the school name; crests sit beside it.
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Saved brand kit grid — instant from cache, click applies live */}
        <div className="mt-3">
          {isLoading ? (
            <div className="flex h-16 items-center justify-center">
              <Spinner className="text-muted-foreground" />
            </div>
          ) : logos.length > 0 || optimisticPreviewUrl ? (
            <>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[11px] font-medium text-muted-foreground">
                  Brand kit
                </span>
                <span className="text-[10.5px] text-muted-foreground">
                  Click to apply
                </span>
              </div>
              <div className="-m-1 grid max-h-44 grid-cols-3 gap-2 overflow-y-auto p-1">
                {logos.map((logo) => {
                  const active = !optimisticPreviewUrl && logo.url === currentUrl;
                  const resolvedSrc = resolveFigureSrc(logo.url);
                  const isFailed = failedImages.has(logo.id);
                  return (
                    <button
                      key={logo.id}
                      type="button"
                      onClick={() => onChange({ logoUrl: logo.url })}
                      title={logo.name || "Apply logo"}
                      className={cn(
                        "group relative flex h-[74px] flex-col items-center justify-between rounded-xl border bg-muted/20 p-1.5 transition-all hover:bg-muted/45",
                        active
                          ? "border-primary bg-primary/5 ring-2 ring-primary/25"
                          : "border-border hover:border-primary/40",
                      )}
                    >
                      <div className="flex w-full flex-1 items-center justify-center overflow-hidden">
                        {isFailed ? (
                          <ImageIcon className="h-5 w-5 text-muted-foreground/50" />
                        ) : (
                          /* eslint-disable-next-line @next/next/no-img-element */
                          <img
                            src={resolvedSrc}
                            alt=""
                            className="max-h-11 max-w-full object-contain transition-transform group-hover:scale-105"
                            onError={() =>
                              setFailedImages((prev) =>
                                new Set(prev).add(logo.id),
                              )
                            }
                          />
                        )}
                      </div>
                      <span className="mt-0.5 w-full truncate text-center text-[10px] text-muted-foreground">
                        {logo.name || "Logo"}
                      </span>
                      {active ? (
                        <span className="absolute right-1 top-1 rounded-full bg-primary p-0.5 text-primary-foreground shadow-xs">
                          <Check className="h-2.5 w-2.5" />
                        </span>
                      ) : null}
                    </button>
                  );
                })}

                {optimisticPreviewUrl ? (
                  <div
                    className="relative flex h-[74px] flex-col items-center justify-between rounded-xl border border-primary bg-primary/5 p-1.5 ring-2 ring-primary/25"
                    aria-label="Uploading logo"
                  >
                    <div className="flex w-full flex-1 items-center justify-center overflow-hidden">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={optimisticPreviewUrl}
                        alt=""
                        className="max-h-11 max-w-full object-contain opacity-80"
                      />
                    </div>
                    <span className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-medium text-primary">
                      <Spinner className="h-2.5 w-2.5" />
                      Saving…
                    </span>
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </div>

        {/* Click / Drag-and-Drop / Paste upload zone */}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onUploadFile(file);
            if (fileRef.current) fileRef.current.value = "";
          }}
        />
        <button
          type="button"
          disabled={isUploading}
          onClick={() => fileRef.current?.click()}
          className={cn(
            "mt-3 flex w-full flex-col items-center justify-center gap-1 rounded-xl border border-dashed px-3 py-3 text-center transition-colors",
            isDragging
              ? "border-primary bg-primary/8 text-primary"
              : "border-border bg-muted/20 text-muted-foreground hover:border-primary/50 hover:bg-muted/40 hover:text-foreground",
            isUploading && "cursor-wait opacity-70",
          )}
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
            {isUploading ? (
              <Spinner className="h-3.5 w-3.5 text-primary" />
            ) : isDragging ? (
              <Upload className="h-3.5 w-3.5 text-primary" />
            ) : (
              <ImageUp className="h-3.5 w-3.5 text-muted-foreground" />
            )}
            {isUploading
              ? "Saving to brand kit…"
              : isDragging
                ? "Drop logo to apply"
                : "Upload, drop, or paste logo"}
          </span>
          <span className="text-[10.5px] text-muted-foreground">
            PNG, JPG, WebP · saved for future papers
          </span>
        </button>
      </PopoverContent>
    </Popover>
  );
}
