"use client";

/**
 * The brand kit, as a settings card.
 *
 * This is where a school's identity is entered once. Everything here is
 * optional and everything degrades: a teacher who never opens this card gets
 * exactly the behaviour that existed before it, and a half-filled kit fills in
 * only the half it knows. A brand kit must never be the reason a paper cannot
 * be printed.
 *
 * Text fields save on blur rather than behind a Save button. There is no
 * multi-field invariant to enforce — each value is independent, and the API
 * patches them independently — so a button would only add a step and a way to
 * lose an edit by navigating away.
 */

import * as React from "react";
import { toast } from "sonner";
import { ImageUp, Trash2, Upload } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  deleteBrandLogo,
  fetchBrandKit,
  updateBrandKit,
  uploadBrandLogo,
  type BrandAsset,
  type BrandKit,
} from "@/lib/api/brand";
import { resolveFigureSrc } from "@/features/editor/extensions/float-image";
import {
  appendBrandLogoToCache,
  cachedBrandKit,
  removeBrandLogoFromCache,
  setBrandHeaderCache,
} from "@/features/editor/header/brand-header";
import {
  prepareLogoFile,
  validateLogoFile,
} from "@/features/editor/header/prepare-logo-file";
import { cn } from "@/lib/utils";

interface PendingUpload {
  id: string;
  previewUrl: string;
  name: string;
}

export function BrandKitCard() {
  const initialKit = React.useMemo(() => cachedBrandKit(), []);
  const [kit, setKit] = React.useState<BrandKit | null>(initialKit);
  const [isLoading, setIsLoading] = React.useState(initialKit === null);
  const [pendingUploads, setPendingUploads] = React.useState<PendingUpload[]>([]);
  const [isDragging, setIsDragging] = React.useState(false);
  const [name, setName] = React.useState(initialKit?.instituteName ?? "");
  const [address, setAddress] = React.useState(initialKit?.instituteAddress ?? "");
  const dragDepthRef = React.useRef(0);
  const pendingUrlsRef = React.useRef<Set<string>>(new Set());
  const fileRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    const urls = pendingUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  React.useEffect(() => {
    let cancelled = false;
    fetchBrandKit()
      .then((loaded) => {
        if (cancelled) return;
        setBrandHeaderCache(loaded);
        setKit(loaded);
        setName(loaded.instituteName);
        setAddress(loaded.instituteAddress);
      })
      .catch((error: any) => {
        if (!cancelled && !cachedBrandKit()) {
          toast.error(error?.message || "Could not load your brand kit.");
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Save one field, but only when it actually changed. */
  const saveField = async (
    field: "instituteName" | "instituteAddress",
    value: string,
  ) => {
    if (!kit) return;
    if (kit[field] === value) return;
    try {
      const updated = await updateBrandKit({ [field]: value });
      setBrandHeaderCache(updated);
      setKit(updated);
    } catch (error: any) {
      toast.error(error?.message || "Could not save that.");
    }
  };

  const handleUpload = async (file: File) => {
    const errorMessage = validateLogoFile(file);
    if (errorMessage) {
      toast.error(errorMessage);
      return;
    }

    const tempId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const previewUrl = URL.createObjectURL(file);
    pendingUrlsRef.current.add(previewUrl);
    setPendingUploads((prev) => [
      ...prev,
      { id: tempId, previewUrl, name: file.name },
    ]);

    try {
      const prepared = await prepareLogoFile(file);
      const asset = await uploadBrandLogo(prepared.file);
      appendBrandLogoToCache(asset);
      setKit((prev) =>
        prev ? { ...prev, logos: [...prev.logos, asset] } : prev,
      );
      toast.success("Logo saved.");
    } catch (error: any) {
      toast.error(error?.message || "Could not upload that image.");
    } finally {
      setPendingUploads((prev) => prev.filter((item) => item.id !== tempId));
      URL.revokeObjectURL(previewUrl);
      pendingUrlsRef.current.delete(previewUrl);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleDelete = async (asset: BrandAsset) => {
    try {
      await deleteBrandLogo(asset.id);
      removeBrandLogoFromCache(asset.id);
      setKit((prev) =>
        prev
          ? { ...prev, logos: prev.logos.filter((l) => l.id !== asset.id) }
          : prev,
      );
      toast.success("Logo removed.");
    } catch (error: any) {
      toast.error(error?.message || "Could not remove that logo.");
    }
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragging(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files || []);
    files.forEach((file) => {
      void handleUpload(file);
    });
  };

  const isUploading = pendingUploads.length > 0;
  const hasAnyLogos = (kit?.logos.length ?? 0) > 0 || pendingUploads.length > 0;

  return (
    <Card variant="section">
      <CardHeader>
        <CardTitle>Institute branding</CardTitle>
        <CardDescription>
          Saved once and offered on every paper header, so a logo never has to
          be uploaded twice. Papers you have already made are unaffected.
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-5">
        {isLoading ? (
          <div className="flex h-24 items-center justify-center">
            <Spinner className="text-muted-foreground" />
          </div>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="brand-name">Institute name</Label>
                <Input
                  id="brand-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onBlur={() => void saveField("instituteName", name.trim())}
                  placeholder="Central Public School"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="brand-address">Address or subtitle</Label>
                <Input
                  id="brand-address"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  onBlur={() =>
                    void saveField("instituteAddress", address.trim())
                  }
                  placeholder="CBSE Affiliation No. 000000"
                />
              </div>
            </div>

            <div className="space-y-2.5">
              <Label>Logos</Label>
              {hasAnyLogos ? (
                <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                  {kit?.logos.map((logo) => (
                    <div
                      key={logo.id}
                      className="group relative flex h-20 items-center justify-center rounded-lg border border-border bg-muted/30 p-2"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={resolveFigureSrc(logo.url)}
                        alt={logo.name || ""}
                        className="max-h-full max-w-full object-contain"
                      />
                      <button
                        type="button"
                        onClick={() => void handleDelete(logo)}
                        aria-label={`Remove ${logo.name || "logo"}`}
                        className="delete-icon-button absolute right-1 top-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(pointer:coarse)]:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                  {pendingUploads.map((item) => (
                    <div
                      key={item.id}
                      className="relative flex h-20 items-center justify-center rounded-lg border border-primary/50 bg-primary/5 p-2"
                      aria-label={`Uploading ${item.name}`}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={item.previewUrl}
                        alt=""
                        className="max-h-full max-w-full object-contain opacity-65"
                      />
                      <span className="absolute bottom-1 inline-flex items-center gap-1 rounded-full bg-background/90 px-1.5 py-0.5 text-[10px] font-medium text-primary shadow-xs">
                        <Spinner className="h-2.5 w-2.5" />
                        Saving
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}

              <input
                ref={fileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleUpload(file);
                }}
              />
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={cn(
                  "flex w-full flex-col items-center justify-center gap-1 rounded-xl border border-dashed px-4 py-4 text-center transition-colors",
                  isDragging
                    ? "border-primary bg-primary/8 text-primary"
                    : "border-border bg-muted/20 text-muted-foreground hover:border-primary/50 hover:bg-muted/35 hover:text-foreground",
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
                  {isDragging
                    ? "Drop logo to upload"
                    : isUploading
                      ? "Saving logo…"
                      : "Click or drop a logo here"}
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">
                  {hasAnyLogos
                    ? "PNG, JPEG, WebP or GIF — oversized images are resized automatically."
                    : "A school crest and a board emblem can both live here. PNG, JPEG, WebP or GIF."}
                </span>
              </button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
