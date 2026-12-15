import { Node, mergeAttributes } from "@tiptap/core";
import {
  ReactNodeViewRenderer,
  NodeViewWrapper,
  NodeViewContent,
} from "@tiptap/react";
import React from "react";
import { toast } from "sonner";
import { Image as ImageIcon, ImagePlus, SlidersHorizontal, Trash, Upload } from "lucide-react";
import { HeaderDetailsEditor } from "@/features/editor/header/header-details-editor";
import { editableHeaderDetails, isEmptyHeaderTable, isGenericPaperTitle, legacyHeaderTableIndex, readHeaderDetails, schoolNameOf, visibleHeaderDetails } from "@/features/editor/header/header-details";

import { HeaderLogoPicker } from "@/features/editor/header/header-logo-picker";
import { appendBrandLogoToCache } from "@/features/editor/header/brand-header";
import {
  preloadImage,
  prepareLogoFile,
  validateLogoFile,
} from "@/features/editor/header/prepare-logo-file";
import { resolveFigureSrc } from "@/features/editor/extensions/float-image";
import {
  DEFAULT_LOGO_HEIGHT,
  fitLogo,
  formatPaperDate,
  resolveLogoSide,
  type LogoAlign,
} from "@/features/editor/header/masthead";
import { uploadBrandLogo } from "@/lib/api/brand";
import { Spinner } from "@/components/ui/spinner";

function logoHeightOf(value: unknown): number {
  const height = Number(value);
  return Number.isFinite(height) && height > 0 ? height : DEFAULT_LOGO_HEIGHT;
}

type PickerAnchorKind = "logo" | "action";

const PaperHeaderComponent = ({ node, updateAttributes, deleteNode, editor, getPos }: any) => {
  const showDate = Boolean(node.attrs.showDate);
  const dateValue = node.attrs.dateValue || "";
  const logoUrl: string = node.attrs.logoUrl || "";
  const logoHeight = logoHeightOf(node.attrs.logoHeight);
  const logoAlign: LogoAlign = node.attrs.logoAlign || "auto";
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const [anchorKind, setAnchorKind] = React.useState<PickerAnchorKind>("logo");
  const [detailsOpen, setDetailsOpen] = React.useState(false);
  const [brandKitVersion, setBrandKitVersion] = React.useState(0);

  // Callback-ref elements so Base UI's PopoverPositioner always gets a live DOM anchor.
  const [logoWrapEl, setLogoWrapEl] = React.useState<HTMLDivElement | null>(null);
  const [emptySlotEl, setEmptySlotEl] = React.useState<HTMLButtonElement | null>(null);
  const [actionBtnEl, setActionBtnEl] = React.useState<HTMLButtonElement | null>(null);

  // Optimistic local blob preview while an uploaded crest saves in the background.
  // Kept strictly in React state so TipTap autosave & undo never persist a blob: URL.
  const [optimisticPreviewUrl, setOptimisticPreviewUrl] = React.useState<string | null>(null);
  const [isUploading, setIsUploading] = React.useState(false);
  const uploadSeqRef = React.useRef(0);
  const activeBlobRef = React.useRef<string | null>(null);

  // Direct drag-and-drop over the header block.
  const [isDragOver, setIsDragOver] = React.useState(false);
  const dragDepthRef = React.useRef(0);

  const headerJSON = node.toJSON();
  const legacyIndex = legacyHeaderTableIndex(headerJSON);
  const hasGenericTitle = headerJSON.content?.some(isGenericPaperTitle);
  const hasEmptyTable = headerJSON.content?.some(isEmptyHeaderTable);
  const details = visibleHeaderDetails(headerJSON);

  // Clean up any active object URL if the header unmounts mid-upload.
  React.useEffect(() => {
    return () => {
      if (activeBlobRef.current) {
        URL.revokeObjectURL(activeBlobRef.current);
        activeBlobRef.current = null;
      }
    };
  }, []);

  // Upgrade the old grid, generic subtitle, and stray empty tables once per header.
  // Preserve other content and attributes, and keep this compatibility step out of Undo.
  React.useEffect(() => {
    if ((legacyIndex < 0 && !hasGenericTitle && !hasEmptyTable) || editor.isDestroyed) return;
    const position = getPos();
    if (typeof position !== "number") return;
    const current = editor.state.doc.nodeAt(position);
    if (current?.type.name !== "paperHeaderBlock") return;

    // Never yank an empty table while the teacher's cursor is actively inside it.
    let cursorInTable = false;
    try {
      const { $from } = editor.state.selection;
      for (let d = $from.depth; d > 0; d -= 1) {
        if ($from.node(d).type.name === "table") {
          cursorInTable = true;
          break;
        }
      }
    } catch {
      cursorInTable = false;
    }

    const json = current.toJSON();
    const index = legacyHeaderTableIndex(json);
    const shouldStripEmptyTable = !cursorInTable && json.content?.some(isEmptyHeaderTable);
    if (index < 0 && !json.content?.some(isGenericPaperTitle) && !shouldStripEmptyTable) return;
    const nextContent = json.content.filter(
      (child: any, i: number) =>
        i !== index &&
        !isGenericPaperTitle(child) &&
        !(shouldStripEmptyTable && isEmptyHeaderTable(child)),
    );
    // PaperHeaderBlock requires `block+`; keep an empty heading if stripping removed everything.
    if (nextContent.length === 0) {
      nextContent.push({ type: "heading", attrs: { level: 1 } });
    }
    const replacement = editor.schema.nodeFromJSON({
      ...json,
      attrs: { ...json.attrs, details: readHeaderDetails(json) },
      content: nextContent,
    });
    editor.view.dispatch(editor.state.tr.replaceWith(position, position + current.nodeSize, replacement).setMeta("addToHistory", false));
  }, [editor, getPos, legacyIndex, hasGenericTitle, hasEmptyTable]);

  const displayLogoUrl = optimisticPreviewUrl || logoUrl;

  // The logo's shape, read once it loads. Until then it shows at its height
  // cap, and "auto" assumes a crest. Keyed by URL, so a new logo is measured
  // afresh without an effect racing a cached image's load event.
  const [measured, setMeasured] = React.useState<{ url: string; ratio: number } | null>(null);
  const ratio = measured?.url === displayLogoUrl ? measured.ratio : null;
  const side = resolveLogoSide(logoAlign, ratio);
  const box = ratio ? fitLogo(ratio, logoHeight, side) : null;

  const clearOptimisticPreview = React.useCallback(() => {
    if (activeBlobRef.current) {
      URL.revokeObjectURL(activeBlobRef.current);
      activeBlobRef.current = null;
    }
    setOptimisticPreviewUrl(null);
  }, []);

  const handleUploadFile = React.useCallback(
    async (file: File) => {
      const errorMessage = validateLogoFile(file);
      if (errorMessage) {
        toast.error(errorMessage);
        return;
      }

      const seq = ++uploadSeqRef.current;
      clearOptimisticPreview();

      const previewUrl = URL.createObjectURL(file);
      activeBlobRef.current = previewUrl;
      setOptimisticPreviewUrl(previewUrl);
      setIsUploading(true);

      let measuredRatio: number | null = null;
      try {
        const prepared = await prepareLogoFile(file);
        if (prepared.width && prepared.height) {
          measuredRatio = prepared.width / prepared.height;
          if (uploadSeqRef.current === seq) {
            setMeasured({ url: previewUrl, ratio: measuredRatio });
          }
        }

        const asset = await uploadBrandLogo(prepared.file);
        appendBrandLogoToCache(asset);
        setBrandKitVersion((v) => v + 1);

        if (uploadSeqRef.current !== seq) {
          return;
        }

        // Preload the permanent URL before clearing the blob preview so the
        // swap is invisible with zero flicker or layout reflow.
        const resolvedPermanent = resolveFigureSrc(asset.url);
        await preloadImage(resolvedPermanent);

        if (uploadSeqRef.current !== seq) {
          return;
        }

        const finalRatio =
          asset.width && asset.height
            ? asset.width / asset.height
            : measuredRatio;
        if (finalRatio) {
          setMeasured({ url: asset.url, ratio: finalRatio });
        }

        updateAttributes({ logoUrl: asset.url });
        clearOptimisticPreview();
        toast.success("Logo saved to your brand kit.");
      } catch (error: any) {
        if (uploadSeqRef.current === seq) {
          clearOptimisticPreview();
        }
        toast.error(error?.message || "Could not upload that image.");
      } finally {
        if (uploadSeqRef.current === seq) {
          setIsUploading(false);
        }
      }
    },
    [clearOptimisticPreview, updateAttributes],
  );

  const handleLogoPatch = React.useCallback(
    (patch: { logoUrl?: string; logoHeight?: number; logoAlign?: LogoAlign }) => {
      if (patch.logoUrl !== undefined) {
        // Explicit logo switch or removal supersedes any in-flight upload on this paper.
        uploadSeqRef.current += 1;
        clearOptimisticPreview();
        setIsUploading(false);
      }
      updateAttributes(patch);
    },
    [clearOptimisticPreview, updateAttributes],
  );

  const openPickerFrom = (kind: PickerAnchorKind) => {
    setAnchorKind(kind);
    setPickerOpen((prev) => (prev && anchorKind === kind ? false : true));
  };

  const handleDateChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    updateAttributes({ dateValue: e.target.value });
  };

  const handleHeaderDragEnter = (e: React.DragEvent) => {
    if (!editor?.isEditable || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleHeaderDragOver = (e: React.DragEvent) => {
    if (!editor?.isEditable || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleHeaderDragLeave = (e: React.DragEvent) => {
    if (!editor?.isEditable || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragOver(false);
  };

  const handleHeaderDrop = (e: React.DragEvent) => {
    if (!editor?.isEditable || !e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      setAnchorKind("logo");
      void handleUploadFile(file);
    }
  };

  const pickerAnchor =
    anchorKind === "action"
      ? actionBtnEl ?? logoWrapEl ?? emptySlotEl
      : logoWrapEl ?? emptySlotEl ?? actionBtnEl;

  const logo = displayLogoUrl ? (
    <div
      ref={setLogoWrapEl}
      className={`paper-header-logo-wrap ${editor?.isEditable ? "is-interactive" : ""} ${pickerOpen && anchorKind === "logo" ? "is-selected" : ""}`}
      contentEditable={false}
      data-side={side}
      role={editor?.isEditable ? "button" : undefined}
      tabIndex={editor?.isEditable ? 0 : undefined}
      title={editor?.isEditable ? "Click to change, resize, or move logo" : undefined}
      aria-label={editor?.isEditable ? "Edit institute logo" : undefined}
      onClick={editor?.isEditable ? () => openPickerFrom("logo") : undefined}
      onKeyDown={
        editor?.isEditable
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                openPickerFrom("logo");
              }
            }
          : undefined
      }
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        // The stored URL is relative (`/media/...`), which only resolves when
        // the frontend and Django share an origin. `resolveFigureSrc` prefixes
        // the API origin otherwise — same helper the figure images use, so the
        // two cannot drift. Deliberately NO `crossOrigin` attribute: setting it
        // against a media host that returns no CORS headers makes the image
        // fail to load outright, and the PDF path does not need it because it
        // inlines every <img> as a data URL before rasterising.
        src={resolveFigureSrc(displayLogoUrl)}
        alt=""
        className={`paper-header-logo ${optimisticPreviewUrl ? "is-uploading" : ""}`}
        onLoad={(e) => {
          const { naturalWidth, naturalHeight } = e.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) {
            setMeasured({ url: displayLogoUrl, ratio: naturalWidth / naturalHeight });
          }
        }}
        // Explicit width AND height once the shape is known: html2canvas
        // cannot do `object-fit`, and the DOCX export reads this box back.
        style={box ? { width: box.width, height: box.height } : { maxHeight: logoHeight }}
      />
      {editor?.isEditable && optimisticPreviewUrl ? (
        <span className="paper-header-logo-status paper-header-edit-only print:hidden">
          <Spinner className="h-2.5 w-2.5" />
          Saving
        </span>
      ) : editor?.isEditable ? (
        <span className="paper-header-logo-badge paper-header-edit-only print:hidden">
          Logo
        </span>
      ) : null}
    </div>
  ) : null;

  // The logo's invisible twin on the far side, so the title centres on the
  // page rather than in whatever width the logo leaves.
  const mirror =
    logo && box && side !== "top" ? (
      <div
        className="paper-header-logo-mirror"
        contentEditable={false}
        aria-hidden="true"
        data-side={side === "left" ? "right" : "left"}
        style={{ width: box.width, height: box.height }}
      />
    ) : null;

  return (
    <NodeViewWrapper
      className={`paper-header-block group ${isDragOver ? "is-drop-target" : ""}`}
      data-show-school-name={node.attrs.showSchoolName !== false}
      onDragEnter={handleHeaderDragEnter}
      onDragOver={handleHeaderDragOver}
      onDragLeave={handleHeaderDragLeave}
      onDrop={handleHeaderDrop}
    >
      <div className="paper-header-shell">
        {logo}
        {mirror}
        {!displayLogoUrl && editor?.isEditable ? (
          <button
            ref={setEmptySlotEl}
            type="button"
            contentEditable={false}
            onClick={() => openPickerFrom("logo")}
            className={`paper-header-logo-slot paper-header-edit-only print:hidden ${pickerOpen && anchorKind === "logo" ? "is-open" : ""}`}
            title="Add or drop your institute's logo"
          >
            <ImagePlus className="h-3.5 w-3.5" />
            <span>Logo</span>
          </button>
        ) : null}
        <NodeViewContent className="paper-header-content" />
        {/* G — date renders ONCE as a formatted span ("Jun 08, 2026").
            The native `<input type="date">` is overlaid invisibly on top of
            the span so a click anywhere on the date opens the picker. PDF/DOCX
            export keeps the same formatted span. */}
        {legacyIndex < 0 && (details.length > 0 || (showDate && formatPaperDate(dateValue))) && (
          <div className="paper-header-details" contentEditable={false}>
            {details.map(field => (
              <span key={field.id} className="paper-header-detail" data-field={field.id}>
                <span className="paper-header-detail-label">{field.label}:</span>{" "}{field.value.trim()}
              </span>
            ))}
            {showDate && formatPaperDate(dateValue) && (
              <div
                className="paper-header-date-row"
                contentEditable={false}
                data-date-value={dateValue}
              >
                <span className="paper-header-date-label">Date:</span>
                <span className="paper-header-date-picker-wrap">
                  <span className="paper-header-date-display">
                    {formatPaperDate(dateValue)}
                  </span>
                  {editor?.isEditable && (
                    <input
                      type="date"
                      value={dateValue}
                      onChange={handleDateChange}
                      className="paper-header-date-input"
                      aria-label="Paper date"
                    />
                  )}
                </span>
          </div>
        )}
          </div>
        )}

        {isDragOver && editor?.isEditable ? (
          <div
            className="paper-header-drop-overlay paper-header-edit-only print:hidden"
            contentEditable={false}
            aria-hidden="true"
          >
            <Upload className="h-4 w-4" />
            <span>Drop institute logo here</span>
          </div>
        ) : null}

        {editor?.isEditable && (
          <div className="paper-header-actions print:hidden" contentEditable={false}>
            <button
              ref={setActionBtnEl}
              type="button"
              onClick={() => openPickerFrom("action")}
              className={`paper-header-action ${displayLogoUrl || pickerOpen ? "is-active" : ""}`}
              title={displayLogoUrl ? "Change logo" : "Add your institute's logo"}
              aria-label={displayLogoUrl ? "Change logo" : "Add your institute's logo"}
              aria-expanded={pickerOpen}
            >
              <ImageIcon className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={() => setDetailsOpen(true)}
              className="paper-header-action paper-header-edit"
              title="Edit paper header"
              aria-label="Edit paper header"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Edit header</span>
            </button>
            <button
              type="button"
              onClick={deleteNode}
              className="paper-header-delete delete-icon-button"
              title="Remove entire paper header"
              aria-label="Remove entire paper header"
            >
              <Trash className="size-4" />
            </button>
          </div>
        )}
      </div>

      {editor?.isEditable ? (
        <HeaderLogoPicker
          open={pickerOpen}
          onOpenChange={setPickerOpen}
          anchor={pickerAnchor}
          currentUrl={logoUrl}
          optimisticPreviewUrl={optimisticPreviewUrl}
          isUploading={isUploading}
          height={logoHeight}
          align={logoAlign}
          brandKitVersion={brandKitVersion}
          onChange={handleLogoPatch}
          onUploadFile={(file) => void handleUploadFile(file)}
        />
      ) : null}
      {detailsOpen && (
        <HeaderDetailsEditor
          schoolName={schoolNameOf(headerJSON)}
          showSchoolName={node.attrs.showSchoolName !== false}
          fields={editableHeaderDetails(headerJSON)}
          hiddenFields={Array.isArray(node.attrs.hiddenFields) ? node.attrs.hiddenFields : []}
          showDate={showDate}
          dateValue={dateValue}
          onClose={() => setDetailsOpen(false)}
          onApply={({ schoolName, ...attrs }) => {
            const position = getPos();
            if (typeof position !== "number" || editor.isDestroyed) return;
            const current = editor.state.doc.nodeAt(position);
            if (current?.type.name !== "paperHeaderBlock") return;
            const json = current.toJSON();
            const content = [...(json.content ?? [])];
            const index = content.findIndex(child => child.type === "heading" && child.attrs?.level === 1);
            // Keep the original rich text when only visibility/details changed.
            if (schoolName !== schoolNameOf(json) || index < 0) {
              const title = { ...(index < 0 ? { type: "heading", attrs: { level: 1 } } : content[index]), content: schoolName.trim() ? [{ type: "text", text: schoolName.trim() }] : [] };
              if (index < 0) content.unshift(title);
              else content[index] = title;
            }
            const replacement = editor.schema.nodeFromJSON({ ...json, attrs: { ...json.attrs, ...attrs }, content });
            editor.view.dispatch(editor.state.tr.replaceWith(position, position + current.nodeSize, replacement));
            setDetailsOpen(false);
          }}
        />
      )}
    </NodeViewWrapper>
  );
};

export const PaperHeaderBlock = Node.create({
  name: "paperHeaderBlock",
  group: "block paperBlock",
  content: "block+",
  draggable: true,
  isolating: true,

  addAttributes() {
    return {
      details: { default: null, rendered: false },
      hiddenFields: { default: [], rendered: false },
      showSchoolName: { default: true, rendered: false },
      // Cluster C.2 — optional locale-formatted date field. Persisted as
      // an ISO `YYYY-MM-DD` string so the editor + exports + answer-script
      // generator all read a stable, timezone-neutral value.
      showDate: { default: false },
      dateValue: { default: "" },
      // The institute's logo. Persisted as the app's own stable `/media/...`
      // URL (see backend `services/media_urls.py`), never a presigned S3 link
      // — a saved paper outlives any signature, and a paper reopened next term
      // must not show a broken crest.
      logoUrl: { default: "" },
      // Printed HEIGHT in px; the width follows from the logo's shape, capped
      // (`fitLogo`). Papers saved with the old `logoWidth` take the default.
      logoHeight: { default: DEFAULT_LOGO_HEIGHT },
      // "auto" | "left" | "right" | "top". Auto puts a wordmark on top and a
      // crest at the left; a school's own choice is a house style.
      logoAlign: { default: "auto" },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-type="paper-header-block"]',
        contentElement: element => element.querySelector(".paper-header-content") ?? element,
        getAttrs: (el) => {
          const element = el as HTMLElement;
          const align = element.getAttribute("data-logo-align");
          let details = null;
          let hiddenFields = [];
          try { details = JSON.parse(element.getAttribute("data-header-details") || "null"); } catch { /* Legacy HTML has no details attribute. */ }
          try { hiddenFields = JSON.parse(element.getAttribute("data-hidden-fields") || "[]"); } catch { /* Ignore malformed imported attributes. */ }
          return {
            details: Array.isArray(details) ? details : null,
            hiddenFields: Array.isArray(hiddenFields) ? hiddenFields.filter(id => typeof id === "string") : [],
            showSchoolName: element.getAttribute("data-show-school-name") !== "false",
            showDate: element.getAttribute("data-show-date") === "true",
            dateValue: element.getAttribute("data-date-value") || "",
            logoUrl: element.getAttribute("data-logo-url") || "",
            logoHeight: logoHeightOf(element.getAttribute("data-logo-height")),
            logoAlign:
              align === "left" || align === "right" || align === "top" ? align : "auto",
          };
        },
      },
    ];
  },

  renderHTML({ HTMLAttributes, node }) {
    HTMLAttributes = { ...HTMLAttributes, ...node?.attrs };
    const showDate = Boolean(HTMLAttributes.showDate);
    const dateValue = (HTMLAttributes.dateValue as string) || "";
    const formattedDate = formatPaperDate(dateValue);
    const logoUrl = (HTMLAttributes.logoUrl as string) || "";
    const logoHeight = logoHeightOf(HTMLAttributes.logoHeight);
    const logoAlign = (HTMLAttributes.logoAlign as string) || "auto";
    // Static markup cannot read the logo's shape, so "auto" assumes a crest.
    const side = resolveLogoSide(logoAlign, null);
    const json = node?.toJSON() ?? { attrs: HTMLAttributes };
    const details = legacyHeaderTableIndex(json) < 0 ? visibleHeaderDetails(json) : [];
    const rootAttributes = { ...HTMLAttributes };
    delete rootAttributes.details;
    delete rootAttributes.hiddenFields;
    delete rootAttributes.showSchoolName;

    // The logo is emitted as a real <img> in the serialized HTML, not as a
    // background or a NodeView-only flourish: the DOCX walker looks for
    // `.paper-header-logo`, and a crest that exists only in the React view
    // would vanish from any file built from this markup.
    const logoNode = logoUrl
      ? [
          "div",
          { class: "paper-header-logo-wrap", "data-side": side },
          [
            "img",
            {
              src: resolveFigureSrc(logoUrl),
              class: "paper-header-logo",
              alt: "",
              style: `max-height:${logoHeight}px;`,
            },
          ],
        ]
      : null;

    return [
      "div",
      mergeAttributes(rootAttributes, {
        "data-header-details": JSON.stringify(readHeaderDetails(json)),
        "data-hidden-fields": JSON.stringify(Array.isArray(HTMLAttributes.hiddenFields) ? HTMLAttributes.hiddenFields : []),
        "data-type": "paper-header-block",
        "data-show-school-name": String(HTMLAttributes.showSchoolName !== false),
        "data-show-date": String(showDate),
        "data-date-value": dateValue,
        "data-logo-url": logoUrl,
        "data-logo-height": String(logoHeight),
        "data-logo-align": logoAlign,
        class: "paper-header-block",
      }),
      [
        "div",
        { class: "paper-header-shell" },
        ...(logoNode ? [logoNode] : []),
        // ProseMirror's rule: the content hole is its parent's only child.
        ["div", { class: "paper-header-content" }, 0],
        ...(details.length > 0 || (showDate && formattedDate)
          ? [["div", { class: "paper-header-details" },
              ...details.map(field => ["span", { class: "paper-header-detail", "data-field": field.id },
                ["span", { class: "paper-header-detail-label" }, field.label + ":"], " " + field.value.trim()]),
              ...(showDate && formattedDate ? [[
              "div",
              { class: "paper-header-date-row" },
              ["span", { class: "paper-header-date-label" }, "Date:"],
              ["span", { class: "paper-header-date-display" }, " " + formattedDate],
            ]] : []),
            ]]
          : []),
      ],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(PaperHeaderComponent);
  },
});
