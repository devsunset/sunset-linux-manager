import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive, ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronRight, Copy, Download, Eye,
  File as FileIcon, FileArchive, FileImage, FileText, Film, Folder, FolderPlus, Hash,
  Home, Info, LayoutGrid, List, MoreVertical, Move, Music, PackageOpen, Pencil,
  RefreshCw, Search, Share2, TerminalSquare, Trash2, Upload, X, ZoomIn, ZoomOut,
} from "lucide-react";
import { ApiError, del, errText, fmtBytes, fmtDate, get, post, put, qs, uploadFile } from "../api";
import type { FileItem, FileList as FileListData, FileProperties, ShareItem } from "../types";
import {
  Empty, Field, ListState, Modal, Pagination, Skeleton, Toggle, copyText, useApp,
  useDebounced, useFetch,
} from "../ui";

const PAGE_SIZE = 24;
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const TEXT_EXT = new Set([
  "txt", "md", "json", "js", "ts", "tsx", "jsx", "css", "html", "xml", "yml", "yaml",
  "toml", "ini", "conf", "sh", "py", "go", "rs", "java", "c", "h", "cpp", "log", "csv", "env",
]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac"]);
const extOf = (item: FileItem) => (item.ext || item.name.split(".").pop() || "").toLowerCase().replace(/^\./, "");
const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function pathFromHash(): string {
  const raw = window.location.hash.replace(/^#\/?/, "");
  const q = raw.indexOf("?");
  if (q < 0 || raw.slice(0, q) !== "files") return "";
  return new URLSearchParams(raw.slice(q + 1)).get("path") ?? "";
}

type SortKey = "name" | "size" | "mtime";
type ModalState =
  | { kind: "mkdir" }
  | { kind: "rename"; item: FileItem }
  | { kind: "copy" | "move"; item: FileItem }
  | { kind: "bulkCopy" | "bulkMove" }
  | { kind: "compress"; item: FileItem }
  | { kind: "preview"; item: FileItem }
  | { kind: "edit"; item: FileItem }
  | { kind: "share"; item: FileItem }
  | { kind: "properties"; item: FileItem }
  | null;

interface UploadJob {
  id: number;
  name: string;
  pct: number;
  status: "queued" | "uploading" | "done" | "error" | "cancelled";
  error?: string;
  abort?: () => void;
}

interface MenuState { item: FileItem; left: number; top?: number; bottom?: number }

export default function Files() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("files.write");
  const canShare = can("files.share");
  const canTerminal = can("terminal.use");

  const [path, setPath] = useState<string>(() => pathFromHash());
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [recursive, setRecursive] = useState(false);
  const searching = dq.trim() !== "";
  const [sort, setSort] = useState<SortKey>("name");
  const [order, setOrder] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(1);
  const [view, setView] = useState<"list" | "grid">(
    () => (localStorage.getItem("slm-files-view") === "grid" ? "grid" : "list"),
  );
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [modal, setModal] = useState<ModalState>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<UploadJob[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const { data, loading, error, reload } = useFetch<FileListData>(
    async (signal) => {
      if (recursive && searching) {
        const r = await get<{ total?: number; items?: FileItem[] } | FileItem[]>(
          `/api/files/search${qs({ q: dq.trim(), path, page, pageSize: PAGE_SIZE })}`, signal,
        );
        const items = Array.isArray(r) ? r : (r.items ?? []);
        const total = Array.isArray(r) ? r.length : (r.total ?? items.length);
        // If the server returned everything at once, sort/page on the client.
        if (items.length === total && total > PAGE_SIZE) {
          const sorted = sortItems(items, sort, order);
          return { path, parent: null, total, items: sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE) };
        }
        return { path, parent: null, total, items: sortItems(items, sort, order) };
      }
      return get<FileListData>(
        `/api/files${qs({ path, q: dq, sort, order, page, pageSize: PAGE_SIZE })}`, signal,
      );
    },
    [path, dq, recursive, sort, order, page],
  );

  useEffect(() => { setPage(1); }, [path, dq, recursive, sort, order]);
  useEffect(() => { setSelected(new Set()); }, [path, dq, recursive]);

  // File path lives in the URL so back/forward and shared links work.
  const openDir = useCallback((p: string) => {
    setPath(p);
    setQ("");
    const hash = p ? `#files?path=${encodeURIComponent(p)}` : "#files";
    if (window.location.hash !== hash) window.history.pushState(null, "", hash);
  }, []);
  useEffect(() => {
    const sync = () => {
      const raw = window.location.hash.replace(/^#\/?/, "");
      if (raw.split("?")[0] !== "files") return;
      const p = pathFromHash();
      setPath((cur) => (cur === p ? cur : p));
    };
    window.addEventListener("popstate", sync);
    window.addEventListener("hashchange", sync);
    return () => {
      window.removeEventListener("popstate", sync);
      window.removeEventListener("hashchange", sync);
    };
  }, []);

  const crumbs = path ? path.split("/") : [];
  const items = data?.items ?? [];
  const pagePaths = items.map((i) => i.path);
  const allSelected = pagePaths.length > 0 && pagePaths.every((p) => selected.has(p));
  const someSelected = pagePaths.some((p) => selected.has(p));
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected && !allSelected;
  }, [someSelected, allSelected]);

  const toggleSelect = (p: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(p)) next.delete(p); else next.add(p);
      return next;
    });
  };

  /* ---------- uploads: 3 in parallel, cancellable, overwrite confirm ---------- */
  const uploadQueue = useRef<{ id: number; file: File }[]>([]);
  const activeUploads = useRef(0);
  const uploadSeq = useRef(0);
  const pathRef = useRef(path);
  pathRef.current = path;

  const patchJob = useCallback((id: number, patch: Partial<UploadJob>) => {
    setUploads((p) => p.map((u) => (u.id === id ? { ...u, ...patch } : u)));
  }, []);

  const runUpload = useCallback(async (id: number, file: File) => {
    const attempt = async (overwrite: boolean): Promise<void> => {
      const handle = uploadFile(pathRef.current, file, (pct) => patchJob(id, { pct }), { overwrite });
      patchJob(id, { status: "uploading", abort: handle.abort });
      await handle.promise;
    };
    try {
      await attempt(false);
      patchJob(id, { status: "done", pct: 100, abort: undefined });
      toast(t("uploadDone", { name: file.name }));
      window.setTimeout(() => setUploads((p) => p.filter((u) => u.id !== id)), 4000);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const ok = await confirm(
          t("uploadOverwriteQ", { name: file.name }), t("uploadOverwriteDesc"), { danger: false },
        );
        if (ok) {
          try {
            await attempt(true);
            patchJob(id, { status: "done", pct: 100, abort: undefined });
            toast(t("uploadDone", { name: file.name }));
            window.setTimeout(() => setUploads((p) => p.filter((u) => u.id !== id)), 4000);
            return;
          } catch (e2) {
            patchJob(id, { status: "error", error: errText(e2, lang), abort: undefined });
            toast(t("uploadFailed", { name: file.name, error: errText(e2, lang) }), false);
            return;
          }
        }
        patchJob(id, { status: "cancelled", abort: undefined });
        return;
      }
      if (e instanceof ApiError && e.code === "CANCELLED") {
        patchJob(id, { status: "cancelled", abort: undefined });
        toast(t("uploadCancelled", { name: file.name }), false);
        return;
      }
      patchJob(id, { status: "error", error: errText(e, lang), abort: undefined });
      toast(t("uploadFailed", { name: file.name, error: errText(e, lang) }), false);
    }
  }, [confirm, lang, patchJob, t, toast]);

  const pumpUploads = useCallback(() => {
    while (activeUploads.current < 3 && uploadQueue.current.length > 0) {
      const job = uploadQueue.current.shift()!;
      activeUploads.current++;
      void runUpload(job.id, job.file).finally(() => {
        activeUploads.current--;
        pumpUploads();
        reload();
      });
    }
  }, [reload, runUpload]);

  const doUpload = (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    const jobs = list.map((file) => ({ id: ++uploadSeq.current, file }));
    setUploads((p) => [...p, ...jobs.map((j) => ({
      id: j.id, name: j.file.name, pct: 0, status: "queued" as const,
    }))]);
    uploadQueue.current.push(...jobs);
    pumpUploads();
  };

  /* ---------- single / bulk actions ---------- */
  const remove = async (item: FileItem) => {
    closeMenu();
    if (!(await confirm(t("deleteFileQ", { name: item.name }), t("deleteFileDesc")))) return;
    try {
      await del(`/api/files${qs({ path: item.path })}`);
      toast(t("movedToTrash"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const bulkDelete = async () => {
    const paths = [...selected];
    if (!(await confirm(t("bulkDeleteQ", { n: paths.length }), t("deleteFileDesc")))) return;
    try {
      await post("/api/files/bulk", { action: "delete", paths });
      toast(t("movedToTrash"));
      setSelected(new Set());
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const bulkZipDownload = async () => {
    const paths = [...selected];
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const destPath = joinPath(path, `archive-${stamp}.zip`);
    try {
      await post("/api/files/zip", { paths, destPath });
      const a = document.createElement("a");
      a.href = `/api/files/download${qs({ path: destPath })}`;
      a.download = destPath.split("/").pop() ?? "archive.zip";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast(t("compressDone"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const unzip = async (item: FileItem) => {
    closeMenu();
    if (!(await confirm(t("unzipQ", { name: item.name }), undefined, { danger: false }))) return;
    try {
      await post("/api/files/unzip", { path: item.path, destDir: dirOf(item.path) });
      toast(t("unzipDone"));
      reload();
    } catch (e) { toast(errText(e, lang), false); }
  };

  const toggleSort = (key: SortKey) => {
    if (sort === key) setOrder(order === "asc" ? "desc" : "asc");
    else { setSort(key); setOrder("asc"); }
  };

  const iconFor = (item: FileItem, size = 18) => {
    if (item.type === "dir") return <Folder size={size} className="file-icon dir" />;
    const ext = extOf(item);
    if (IMAGE_EXT.has(ext)) return <FileImage size={size} className="file-icon img" />;
    if (VIDEO_EXT.has(ext)) return <Film size={size} className="file-icon img" />;
    if (AUDIO_EXT.has(ext)) return <Music size={size} className="file-icon img" />;
    if (ext === "zip") return <FileArchive size={size} className="file-icon txt" />;
    if (TEXT_EXT.has(ext)) return <FileText size={size} className="file-icon txt" />;
    return <FileIcon size={size} className="file-icon" />;
  };

  const openItem = (item: FileItem) => {
    if (item.type === "dir") openDir(item.path);
    else setModal({ kind: "preview", item });
  };

  /* ---------- row menu (portal, flips up near the bottom) ---------- */
  const closeMenu = useCallback(() => {
    setMenu(null);
    menuTriggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".row-menu")) setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeMenu(); };
    const onScroll = (e: Event) => {
      if (!(e.target as HTMLElement).closest?.(".row-menu")) setMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onScroll);
    };
  }, [menu, closeMenu]);

  const openMenu = (item: FileItem, trigger: HTMLElement) => {
    if (menu?.item.path === item.path) { setMenu(null); return; }
    menuTriggerRef.current = trigger;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 224;
    const estHeight = 430;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    if (rect.bottom + estHeight > window.innerHeight && rect.top > estHeight / 2) {
      setMenu({ item, left, bottom: window.innerHeight - rect.top + 4 });
    } else {
      setMenu({ item, left, top: rect.bottom + 4 });
    }
  };

  const menuButton = (item: FileItem) => (
    <button
      className="icon-btn" aria-label={`${t("actions")}: ${item.name}`} aria-haspopup="menu"
      aria-expanded={menu?.item.path === item.path}
      onClick={(e) => { e.stopPropagation(); openMenu(item, e.currentTarget); }}
    >
      <MoreVertical size={17} />
    </button>
  );

  const renderMenu = () => {
    if (!menu) return null;
    const item = menu.item;
    const act = (fn: () => void) => () => { setMenu(null); fn(); };
    return createPortal(
      <div
        className="row-menu" role="menu"
        style={{ left: menu.left, top: menu.top, bottom: menu.bottom }}
      >
        {item.type === "dir" ? (
          <button role="menuitem" onClick={act(() => openDir(item.path))}>
            <Folder size={15} /> {t("folder")}
          </button>
        ) : (
          <button role="menuitem" onClick={act(() => setModal({ kind: "preview", item }))}>
            <Eye size={15} /> {t("preview")}
          </button>
        )}
        <a
          role="menuitem" href={`/api/files/download${qs({ path: item.path })}`} download
          onClick={() => setMenu(null)}
        >
          <Download size={15} /> {item.type === "dir" ? t("downloadZip") : t("download")}
        </a>
        {canWrite && item.type === "file" && TEXT_EXT.has(extOf(item)) && (
          <button role="menuitem" onClick={act(() => setModal({ kind: "edit", item }))}>
            <Pencil size={15} /> {t("editText")}
          </button>
        )}
        {canShare && item.type === "file" && (
          <button role="menuitem" onClick={act(() => setModal({ kind: "share", item }))}>
            <Share2 size={15} /> {t("share")}
          </button>
        )}
        <button role="menuitem" onClick={act(() => setModal({ kind: "properties", item }))}>
          <Info size={15} /> {t("properties")}
        </button>
        {canWrite && (
          <>
            <button role="menuitem" onClick={act(() => setModal({ kind: "rename", item }))}>
              <Pencil size={15} /> {t("rename")}
            </button>
            <button role="menuitem" onClick={act(() => setModal({ kind: "copy", item }))}>
              <Copy size={15} /> {t("copy")}
            </button>
            <button role="menuitem" onClick={act(() => setModal({ kind: "move", item }))}>
              <Move size={15} /> {t("move")}
            </button>
            <button role="menuitem" onClick={act(() => setModal({ kind: "compress", item }))}>
              <Archive size={15} /> {t("compress")}
            </button>
            {item.type === "file" && extOf(item) === "zip" && (
              <button role="menuitem" onClick={() => void unzip(item)}>
                <PackageOpen size={15} /> {t("unzip")}
              </button>
            )}
            <button role="menuitem" className="danger-text" onClick={() => void remove(item)}>
              <Trash2 size={15} /> {t("delete")}
            </button>
          </>
        )}
      </div>,
      document.body,
    );
  };

  const checkbox = (item: FileItem) => (
    <input
      type="checkbox" className="row-check" checked={selected.has(item.path)}
      aria-label={t("selectItem", { name: item.name })}
      onClick={(e) => e.stopPropagation()}
      onChange={() => toggleSelect(item.path)}
    />
  );

  return (
    <section
      onDragOver={(e) => { if (canWrite) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (canWrite) doUpload(e.dataTransfer.files);
      }}
    >
      <div className="page-head">
        <h1>{t("filesTitle")}</h1>
        <div className="head-actions">
          {canWrite && (
            <>
              <button className="btn" onClick={() => setModal({ kind: "mkdir" })}>
                <FolderPlus size={15} /> {t("newFolder")}
              </button>
              <button className="btn primary" onClick={() => fileInput.current?.click()}>
                <Upload size={15} /> {t("upload")}
              </button>
              <input
                ref={fileInput} type="file" multiple hidden
                onChange={(e) => { if (e.target.files) doUpload(e.target.files); e.target.value = ""; }}
              />
            </>
          )}
          {canTerminal && (
            <button
              className="btn"
              onClick={() => { window.location.hash = `#/terminal?cwd=${encodeURIComponent(path)}`; }}
            >
              <TerminalSquare size={15} /> {t("openTerminalHere")}
            </button>
          )}
          <button className="btn" onClick={reload} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>

      <nav className="breadcrumb card" aria-label={t("breadcrumb")}>
        <button className={path === "" ? "crumb current" : "crumb"} onClick={() => openDir("")}>
          <Home size={15} /> {t("root")}
        </button>
        {crumbs.map((c, i) => {
          const p = crumbs.slice(0, i + 1).join("/");
          return (
            <span key={p} className="crumb-wrap">
              <ChevronRight size={14} className="muted" />
              <button
                className={i === crumbs.length - 1 ? "crumb current" : "crumb"}
                aria-current={i === crumbs.length - 1 ? "page" : undefined}
                onClick={() => openDir(p)}
              >
                {c}
              </button>
            </span>
          );
        })}
      </nav>

      <div className="toolbar card">
        <div className="search-box grow">
          <Search size={16} />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("searchFiles")} aria-label={t("search")} />
        </div>
        <label className="recursive-toggle" title={t("searchRecursiveHint")}>
          <Toggle checked={recursive} onChange={setRecursive} label={t("searchRecursive")} />
          <span>{t("searchRecursive")}</span>
        </label>
        {/* Sorting lives in the table header in list view; the select is the
            single sort control in grid view (no duplicate entry points). */}
        {view === "grid" && (
          <>
            <select
              className="input select-auto" value={sort} aria-label={t("sortBy")}
              onChange={(e) => setSort(e.target.value as SortKey)}
            >
              <option value="name">{t("sortName")}</option>
              <option value="size">{t("sortSize")}</option>
              <option value="mtime">{t("sortMtime")}</option>
            </select>
            <button
              className="btn" onClick={() => setOrder(order === "asc" ? "desc" : "asc")}
              aria-label={order === "asc" ? t("asc") : t("desc")} title={order === "asc" ? t("asc") : t("desc")}
            >
              {order === "asc" ? <ArrowUpNarrowWide size={16} /> : <ArrowDownWideNarrow size={16} />}
              <span className="hide-sm">{order === "asc" ? t("asc") : t("desc")}</span>
            </button>
          </>
        )}
        <div className="seg" role="group" aria-label={t("viewMode")}>
          <button
            className={view === "list" ? "seg-btn active" : "seg-btn"} aria-label={t("listView")} aria-pressed={view === "list"}
            onClick={() => { setView("list"); localStorage.setItem("slm-files-view", "list"); }}
          ><List size={16} /></button>
          <button
            className={view === "grid" ? "seg-btn active" : "seg-btn"} aria-label={t("gridView")} aria-pressed={view === "grid"}
            onClick={() => { setView("grid"); localStorage.setItem("slm-files-view", "grid"); }}
          ><LayoutGrid size={16} /></button>
        </div>
      </div>
      {canWrite && <p className="muted small upload-hint">{t("uploadHint")}</p>}

      {selected.size > 0 && (
        <div className="selection-bar card" role="region" aria-label={t("selectedCount", { n: selected.size })}>
          <strong>{t("selectedCount", { n: selected.size })}</strong>
          <div className="head-actions">
            {canWrite && (
              <>
                <button className="btn sm" onClick={() => setModal({ kind: "bulkCopy" })}>
                  <Copy size={14} /> {t("bulkCopy")}
                </button>
                <button className="btn sm" onClick={() => setModal({ kind: "bulkMove" })}>
                  <Move size={14} /> {t("bulkMove")}
                </button>
                <button className="btn sm" onClick={() => void bulkZipDownload()}>
                  <Archive size={14} /> {t("downloadZip")}
                </button>
                <button className="btn sm danger-ghost" onClick={() => void bulkDelete()}>
                  <Trash2 size={14} /> {t("bulkDelete")}
                </button>
              </>
            )}
            <button className="btn sm" onClick={() => setSelected(new Set())}>
              <X size={14} /> {t("clearSelection")}
            </button>
          </div>
        </div>
      )}

      {dragging && <div className="drop-overlay">{t("dropHere")}</div>}
      {uploads.length > 0 && (
        <div className="card upload-list">
          {uploads.map((u) => (
            <div key={u.id} className="upload-row">
              <span className="upload-name ellipsis" title={u.name}>
                {u.status === "queued" ? `${t("loading")} ${u.name}` : `${t("uploading")}: ${u.name}`}
              </span>
              <div className="meter grow"><div style={{ width: `${u.pct}%` }} /></div>
              <span className={`nowrap ${u.status === "error" ? "text-err" : "muted"}`}>
                {u.status === "error" ? u.error
                  : u.status === "cancelled" ? t("cancel")
                  : u.status === "done" ? "100%"
                  : `${u.pct}%`}
              </span>
              {(u.status === "uploading" || u.status === "queued") && (
                <button
                  className="icon-btn" aria-label={`${t("uploadCancel")}: ${u.name}`}
                  onClick={() => {
                    if (u.status === "queued") {
                      uploadQueue.current = uploadQueue.current.filter((j) => j.id !== u.id);
                      patchJob(u.id, { status: "cancelled" });
                    } else u.abort?.();
                  }}
                >
                  <X size={15} />
                </button>
              )}
              {(u.status === "error" || u.status === "cancelled") && (
                <button
                  className="icon-btn" aria-label={`${t("dismiss")}: ${u.name}`}
                  onClick={() => setUploads((p) => p.filter((x) => x.id !== u.id))}
                >
                  <X size={15} />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <ListState
        loading={loading} error={error} isEmpty={items.length === 0}
        searching={searching} onRetry={reload}
      >
        {view === "list" ? (
          <div className="table-wrap card">
            <table className="table files-table">
              <thead>
                <tr>
                  <th className="check-col">
                    <input
                      ref={selectAllRef} type="checkbox" className="row-check"
                      checked={allSelected} aria-label={t("selectAll")}
                      onChange={() => setSelected(allSelected ? new Set() : new Set(pagePaths))}
                    />
                  </th>
                  <th><button className="th-btn" onClick={() => toggleSort("name")}>{t("name")}{sort === "name" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                  <th className="num"><button className="th-btn" onClick={() => toggleSort("size")}>{t("size")}{sort === "size" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                  <th><button className="th-btn" onClick={() => toggleSort("mtime")}>{t("modified")}{sort === "mtime" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                  <th className="actions-col">{t("actions")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr
                    key={item.path} className="clickable" tabIndex={0}
                    aria-label={item.name}
                    onClick={() => openItem(item)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault();
                        openItem(item);
                      }
                    }}
                  >
                    <td className="check-col">{checkbox(item)}</td>
                    <td>
                      <span className="file-name">
                        {iconFor(item)}
                        <span className="file-name-text">
                          <span className="ellipsis" title={item.name}>{item.name}</span>
                          {recursive && searching && (
                            <span className="muted small ellipsis" title={item.path}>{item.path}</span>
                          )}
                        </span>
                      </span>
                    </td>
                    <td className="num nowrap">{item.type === "dir" ? "—" : fmtBytes(item.size)}</td>
                    <td className="nowrap">{fmtDate(item.mtime, lang)}</td>
                    <td className="actions-col">{menuButton(item)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="file-grid">
            {path !== "" && !searching && (
              <button
                className="card file-card parent-card"
                onClick={() => openDir(dirOf(path))}
                aria-label={t("parentFolder")}
              >
                <div className="file-card-top"><Folder size={34} className="file-icon dir" /></div>
                <div className="file-card-name">..</div>
                <div className="muted small">{t("parentFolder")}</div>
              </button>
            )}
            {items.map((item) => (
              <div
                key={item.path} className="card file-card clickable" tabIndex={0} role="button"
                aria-label={item.name}
                onClick={() => openItem(item)}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                    e.preventDefault();
                    openItem(item);
                  }
                }}
              >
                <div className="file-card-top">
                  <span className="file-card-check">{checkbox(item)}{iconFor(item, 34)}</span>
                  {menuButton(item)}
                </div>
                <div className="file-card-name ellipsis" title={item.name}>{item.name}</div>
                {recursive && searching && (
                  <div className="muted small ellipsis" title={item.path}>{item.path}</div>
                )}
                <div className="muted small">
                  {item.type === "dir" ? t("folder") : fmtBytes(item.size)} · {fmtDate(item.mtime, lang)}
                </div>
              </div>
            ))}
          </div>
        )}
      </ListState>
      <Pagination page={page} total={data?.total ?? 0} pageSize={PAGE_SIZE} onPage={setPage} />
      {renderMenu()}

      {modal?.kind === "mkdir" && (
        <NameModal
          title={t("newFolder")} label={t("folderName")} initial=""
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            await post("/api/files/mkdir", { path: joinPath(path, name) });
            toast(t("created"));
            setModal(null);
            reload();
          }}
        />
      )}
      {modal?.kind === "rename" && (
        <NameModal
          title={t("rename")} label={t("newName")} initial={modal.item.name}
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            await post("/api/files/rename", {
              from: modal.item.path, to: joinPath(dirOf(modal.item.path), name),
            });
            toast(t("saved"));
            setModal(null);
            reload();
          }}
        />
      )}
      {modal?.kind === "compress" && (
        <NameModal
          title={t("compress")} label={t("archiveName")}
          initial={`${modal.item.name.replace(/\.[^.]+$/, "")}.zip`}
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            const destPath = joinPath(dirOf(modal.item.path), name.endsWith(".zip") ? name : `${name}.zip`);
            await post("/api/files/zip", { paths: [modal.item.path], destPath });
            toast(t("compressDone"));
            setModal(null);
            reload();
          }}
        />
      )}
      {(modal?.kind === "copy" || modal?.kind === "move") && (
        <FolderPickerModal
          title={modal.kind === "copy" ? t("copy") : t("move")}
          initialPath={dirOf(modal.item.path)}
          initialName={modal.item.name}
          onClose={() => setModal(null)}
          onPick={async (destDir, destName) => {
            const to = joinPath(destDir, destName || modal.item.name);
            if (to === modal.item.path || to.startsWith(`${modal.item.path}/`)) {
              throw new Error(t("errConflict"));
            }
            await post(`/api/files/${modal.kind}`, { from: modal.item.path, to });
            toast(t("saved"));
            setModal(null);
            reload();
          }}
        />
      )}
      {(modal?.kind === "bulkCopy" || modal?.kind === "bulkMove") && (
        <FolderPickerModal
          title={modal.kind === "bulkCopy" ? t("bulkCopy") : t("bulkMove")}
          initialPath={path}
          onClose={() => setModal(null)}
          onPick={async (destDir) => {
            await post("/api/files/bulk", {
              action: modal.kind === "bulkCopy" ? "copy" : "move",
              paths: [...selected], to: destDir,
            });
            toast(t("bulkDone"));
            setSelected(new Set());
            setModal(null);
            reload();
          }}
        />
      )}
      {modal?.kind === "preview" && (
        <PreviewModal item={modal.item} onClose={() => setModal(null)}
          onEdit={canWrite && TEXT_EXT.has(extOf(modal.item))
            ? () => setModal({ kind: "edit", item: modal.item }) : undefined} />
      )}
      {modal?.kind === "edit" && (
        <EditorModal item={modal.item} onClose={() => setModal(null)} onSaved={reload} />
      )}
      {modal?.kind === "share" && (
        <ShareModal item={modal.item} onClose={() => setModal(null)} />
      )}
      {modal?.kind === "properties" && (
        <PropertiesModal item={modal.item} canWrite={canWrite} onClose={() => setModal(null)} onChanged={reload} />
      )}
    </section>
  );
}

function sortItems(items: FileItem[], sort: SortKey, order: "asc" | "desc"): FileItem[] {
  const dir = order === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    if (sort === "size") return (a.size - b.size) * dir;
    if (sort === "mtime") return (new Date(a.mtime).getTime() - new Date(b.mtime).getTime()) * dir;
    return a.name.localeCompare(b.name) * dir;
  });
}

function NameModal({
  title, label, initial, onClose, onSubmit,
}: {
  title: string; label: string; initial: string;
  onClose: () => void; onSubmit: (value: string) => Promise<void>;
}) {
  const { t, lang, toast } = useApp();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const v = value.trim();
    if (!v) { setError(t("required")); return; }
    if (v.includes("/") || v === "." || v === "..") { setError(t("invalidName")); return; }
    setBusy(true);
    try { await onSubmit(v); }
    catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={label} error={error}>
          <input
            className="input" value={value} autoFocus aria-invalid={Boolean(error)}
            onChange={(e) => { setValue(e.target.value); setError(""); }}
          />
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy}>{t("confirm")}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Folder browser for copy/move destinations (no raw path typing). */
function FolderPickerModal({
  title, initialPath, initialName, onClose, onPick,
}: {
  title: string;
  initialPath: string;
  initialName?: string;
  onClose: () => void;
  onPick: (destDir: string, destName?: string) => Promise<void>;
}) {
  const { t, lang, toast } = useApp();
  const [dir, setDir] = useState(initialPath);
  const [name, setName] = useState(initialName ?? "");
  const [nameError, setNameError] = useState("");
  const [busy, setBusy] = useState(false);

  const { data, loading, error, reload } = useFetch<FileListData>(
    (signal) => get<FileListData>(
      `/api/files${qs({ path: dir, sort: "name", order: "asc", page: 1, pageSize: 200 })}`, signal,
    ),
    [dir],
  );
  const folders = useMemo(
    () => (data?.items ?? []).filter((i) => i.type === "dir"),
    [data],
  );
  const crumbs = dir ? dir.split("/") : [];

  const submit = async () => {
    if (initialName !== undefined) {
      const v = name.trim();
      if (!v) { setNameError(t("required")); return; }
      if (v.includes("/") || v === "." || v === "..") { setNameError(t("invalidName")); return; }
    }
    setBusy(true);
    try { await onPick(dir, initialName !== undefined ? name.trim() : undefined); }
    catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <p className="muted small">{t("pickFolderHint")}</p>
      <nav className="breadcrumb picker-crumb" aria-label={t("breadcrumb")}>
        <button className={dir === "" ? "crumb current" : "crumb"} onClick={() => setDir("")}>
          <Home size={15} /> {t("root")}
        </button>
        {crumbs.map((c, i) => {
          const p = crumbs.slice(0, i + 1).join("/");
          return (
            <span key={p} className="crumb-wrap">
              <ChevronRight size={14} className="muted" />
              <button className={i === crumbs.length - 1 ? "crumb current" : "crumb"} onClick={() => setDir(p)}>
                {c}
              </button>
            </span>
          );
        })}
      </nav>
      <div className="folder-picker-list">
        <ListState
          loading={loading} error={error} isEmpty={folders.length === 0}
          emptyText={t("noSubFolders")} onRetry={reload}
        >
          <ul className="folder-picker">
            {folders.map((f) => (
              <li key={f.path}>
                <button onClick={() => setDir(f.path)}>
                  <Folder size={16} className="file-icon dir" />
                  <span className="ellipsis">{f.name}</span>
                  <ChevronRight size={14} className="muted" />
                </button>
              </li>
            ))}
          </ul>
        </ListState>
      </div>
      <p className="muted small">
        {t("destPath")}: <span className="mono">{dir || t("root")}</span>
      </p>
      {initialName !== undefined && (
        <Field label={t("destName")} error={nameError}>
          <input
            className="input" value={name} autoFocus aria-invalid={Boolean(nameError)}
            onChange={(e) => { setName(e.target.value); setNameError(""); }}
          />
        </Field>
      )}
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>
          {t("selectThisFolder")}
        </button>
      </div>
    </Modal>
  );
}

function PreviewModal({ item, onClose, onEdit }: { item: FileItem; onClose: () => void; onEdit?: () => void }) {
  const { t } = useApp();
  const ext = extOf(item);
  const isImage = IMAGE_EXT.has(ext);
  const isText = TEXT_EXT.has(ext);
  const isPdf = ext === "pdf";
  const isVideo = VIDEO_EXT.has(ext);
  const isAudio = AUDIO_EXT.has(ext);
  const [zoomed, setZoomed] = useState(false);
  const src = `/api/files/preview${qs({ path: item.path })}`;

  const { data: textData, loading, error, reload } = useFetch<{ content: string }>(
    (signal) => get<{ content: string }>(`/api/files/content${qs({ path: item.path })}`, signal),
    [item.path],
    { enabled: isText },
  );

  return (
    <Modal title={item.name} onClose={onClose} wide>
      {isImage ? (
        <div className={`preview-img-wrap ${zoomed ? "zoomed" : ""}`}>
          <img
            className="preview-img" src={src} alt={item.name}
            onClick={() => setZoomed(!zoomed)}
          />
        </div>
      ) : isPdf ? (
        <iframe className="preview-frame" src={src} title={item.name} />
      ) : isVideo ? (
        <video className="preview-media" src={src} controls />
      ) : isAudio ? (
        <audio className="preview-audio" src={src} controls />
      ) : isText ? (
        <ListState loading={loading} error={error} isEmpty={!textData} onRetry={reload}>
          <pre className="preview-text">{textData?.content}</pre>
        </ListState>
      ) : (
        <Empty text={t("previewUnsupported")} />
      )}
      <div className="modal-actions">
        {isImage && (
          <button className="btn" onClick={() => setZoomed(!zoomed)}>
            {zoomed ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
            {zoomed ? t("imageZoomOut") : t("imageZoomIn")}
          </button>
        )}
        {onEdit && <button className="btn" onClick={onEdit}><Pencil size={15} /> {t("editText")}</button>}
        <a className="btn" href={`/api/files/download${qs({ path: item.path })}`} download>
          <Download size={15} /> {t("download")}
        </a>
        <button className="btn primary" onClick={onClose}>{t("close")}</button>
      </div>
    </Modal>
  );
}

function EditorModal({ item, onClose, onSaved }: { item: FileItem; onClose: () => void; onSaved: () => void }) {
  const { t, lang, toast, confirm } = useApp();
  const [content, setContent] = useState<string | null>(null);
  const [original, setOriginal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const dirty = content !== null && original !== null && content !== original;

  const loadContent = useCallback(async () => {
    try {
      const r = await get<{ content: string }>(`/api/files/content${qs({ path: item.path })}`);
      setContent(r.content);
      setOriginal(r.content);
      setConflict(false);
    } catch (e) {
      toast(errText(e, lang), false);
      onClose();
    }
  }, [item.path, lang, onClose, toast]);

  useEffect(() => { void loadContent(); }, [loadContent]);

  const requestClose = async () => {
    if (dirty && !(await confirm(t("editorDirtyQ"), t("editorDirtyDesc")))) return;
    onClose();
  };

  const save = async () => {
    if (content === null) return;
    setBusy(true);
    try {
      await put("/api/files/content", { path: item.path, content });
      toast(t("editorSaved"));
      setOriginal(content);
      onSaved();
      onClose();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true);
      else toast(errText(e, lang), false);
    } finally { setBusy(false); }
  };

  return (
    <Modal
      title={`${t("editText")} · ${item.name}${dirty ? ` (${t("unsavedChanges")})` : ""}`}
      onClose={() => void requestClose()} wide
    >
      {conflict && (
        <div className="inline-error" role="alert">
          <span>{t("editorConflict")}</span>
          <button className="btn sm" onClick={() => void loadContent()}>{t("editorReload")}</button>
        </div>
      )}
      {content === null ? <Skeleton rows={6} /> : (
        <textarea
          className="input editor" value={content} spellCheck={false} autoFocus
          onChange={(e) => setContent(e.target.value)} aria-label={item.name}
        />
      )}
      <div className="modal-actions">
        <button className="btn" onClick={() => void requestClose()}>{t("cancel")}</button>
        <button className="btn primary" disabled={busy || content === null || !dirty} onClick={() => void save()}>
          {t("save")}
        </button>
      </div>
    </Modal>
  );
}

function ShareModal({ item, onClose }: { item: FileItem; onClose: () => void }) {
  const { t, lang, toast } = useApp();
  const [days, setDays] = useState("");
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<ShareItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    const d = days.trim() === "" ? undefined : Number(days);
    if (d !== undefined && (!Number.isFinite(d) || d <= 0)) { setError(t("invalidNumber")); return; }
    setBusy(true);
    try {
      const r = await post<{ item?: ShareItem } & Partial<ShareItem>>("/api/shares", {
        path: item.path,
        ...(d !== undefined ? { expiresInDays: d } : {}),
        ...(password ? { password } : {}),
      });
      setResult((r.item ?? r) as ShareItem);
      toast(t("shareCreated"));
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  const absUrl = result
    ? (result.url?.startsWith("http") ? result.url : `${window.location.origin}${result.url?.startsWith("/") ? "" : "/"}${result.url ?? `/s/${result.token}`}`)
    : "";

  return (
    <Modal title={`${t("share")} · ${item.name}`} onClose={onClose}>
      {result ? (
        <>
          <Field label="URL">
            <input className="input mono" readOnly value={absUrl} onFocus={(e) => e.target.select()} />
          </Field>
          <div className="modal-actions">
            <button className="btn" onClick={onClose}>{t("close")}</button>
            <button className="btn primary" onClick={async () => {
              const ok = await copyText(absUrl);
              toast(ok ? t("copied") : t("copyFailed"), ok);
            }}>{t("copyUrl")}</button>
          </div>
        </>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Field label={t("shareExpiresDays")} error={error}>
            <input className="input" type="number" min="1" value={days} aria-invalid={Boolean(error)}
              onChange={(e) => { setDays(e.target.value); setError(""); }} />
          </Field>
          <Field label={t("sharePassword")}>
            <input className="input" type="password" value={password} autoComplete="new-password"
              onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
            <button type="submit" className="btn primary" disabled={busy}>{t("create")}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Parse a mode given as "755", 493, "0755" or "rwxr-xr-x" into 9 bits. */
function parseMode(props: FileProperties | null): boolean[] {
  const raw = props?.mode ?? props?.permissions;
  const bits = new Array<boolean>(9).fill(false);
  if (typeof raw === "string" && /^[rwx-]{9}$/.test(raw)) {
    return raw.split("").map((c) => c !== "-");
  }
  let value: number | null = null;
  if (typeof raw === "number") value = raw > 0o777 ? raw & 0o777 : raw;
  else if (typeof raw === "string" && /^[0-7]{3,4}$/.test(raw)) value = parseInt(raw, 8) & 0o777;
  if (value === null) return bits;
  for (let i = 0; i < 9; i++) bits[i] = Boolean(value & (1 << (8 - i)));
  return bits;
}
function bitsToOctal(bits: boolean[]): string {
  let s = "";
  for (let g = 0; g < 3; g++) {
    s += String((bits[g * 3] ? 4 : 0) + (bits[g * 3 + 1] ? 2 : 0) + (bits[g * 3 + 2] ? 1 : 0));
  }
  return s;
}

function PropertiesModal({
  item, canWrite, onClose, onChanged,
}: { item: FileItem; canWrite: boolean; onClose: () => void; onChanged: () => void }) {
  const { t, lang, toast } = useApp();
  const { data: props, loading, error, reload } = useFetch<FileProperties>(
    (signal) => get<FileProperties>(`/api/files/properties${qs({ path: item.path })}`, signal),
    [item.path],
  );
  const [bits, setBits] = useState<boolean[] | null>(null);
  const [octal, setOctal] = useState("");
  const [octalError, setOctalError] = useState("");
  const [busy, setBusy] = useState(false);
  const [checksum, setChecksum] = useState<{ algorithm: string; value: string } | null>(null);
  const [checksumBusy, setChecksumBusy] = useState(false);

  useEffect(() => {
    if (props && bits === null) {
      const parsed = parseMode(props);
      setBits(parsed);
      setOctal(bitsToOctal(parsed));
    }
  }, [props, bits]);

  const setBit = (i: number, v: boolean) => {
    if (!bits) return;
    const next = [...bits];
    next[i] = v;
    setBits(next);
    setOctal(bitsToOctal(next));
    setOctalError("");
  };
  const setOctalValue = (v: string) => {
    setOctal(v);
    if (/^[0-7]{3}$/.test(v)) {
      setOctalError("");
      const parsed = parseMode({ path: item.path, mode: v });
      setBits(parsed);
    } else setOctalError(t("invalidOctal"));
  };

  const applyChmod = async () => {
    if (!/^[0-7]{3}$/.test(octal)) { setOctalError(t("invalidOctal")); return; }
    setBusy(true);
    try {
      await post("/api/files/chmod", { path: item.path, mode: octal });
      toast(t("chmodDone"));
      reload();
      onChanged();
    } catch (e) { toast(errText(e, lang), false); }
    finally { setBusy(false); }
  };

  const computeChecksum = async () => {
    setChecksumBusy(true);
    try {
      const r = await get<Record<string, unknown>>(`/api/files/checksum${qs({ path: item.path })}`);
      const value = String(r.checksum ?? r.hash ?? r.sha256 ?? r.value ?? "");
      const algorithm = String(r.algorithm ?? (r.sha256 ? "SHA-256" : "SHA-256"));
      setChecksum({ algorithm, value });
    } catch (e) { toast(errText(e, lang), false); }
    finally { setChecksumBusy(false); }
  };

  const groups = [t("permOwner"), t("permGroup"), t("permOthers")];
  const perms = [t("permRead"), t("permWrite"), t("permExec")];

  return (
    <Modal title={`${t("properties")} · ${item.name}`} onClose={onClose} wide>
      <ListState loading={loading} error={error} isEmpty={!props} onRetry={reload}>
        {props && (
          <>
            <dl className="kv">
              <div><dt>{t("pathLabel")}</dt><dd className="mono break">{props.path ?? item.path}</dd></div>
              <div><dt>{t("type")}</dt><dd>{props.type === "dir" || item.type === "dir" ? t("folder") : t("file")}</dd></div>
              <div><dt>{t("size")}</dt><dd>{fmtBytes(props.size ?? item.size)}</dd></div>
              <div>
                <dt>{t("owner")}</dt>
                <dd>{props.owner ?? (props.uid !== undefined ? String(props.uid) : "—")}</dd>
              </div>
              <div>
                <dt>{t("group")}</dt>
                <dd>{props.group ?? (props.gid !== undefined ? String(props.gid) : "—")}</dd>
              </div>
              <div>
                <dt>{t("permissions")}</dt>
                <dd className="mono">
                  {typeof props.permissions === "string" ? props.permissions : ""}
                  {props.mode !== undefined ? ` (${String(props.mode)})` : ""}
                  {props.permissions === undefined && props.mode === undefined ? "—" : ""}
                </dd>
              </div>
              <div><dt>{t("modified")}</dt><dd>{fmtDate(props.mtime ?? item.mtime, lang)}</dd></div>
              {props.ctime && <div><dt>{t("createdTime")}</dt><dd>{fmtDate(props.ctime, lang)}</dd></div>}
              {props.atime && <div><dt>{t("accessedTime")}</dt><dd>{fmtDate(props.atime, lang)}</dd></div>}
            </dl>

            {item.type === "file" && (
              <div className="props-section">
                <h3 className="props-title"><Hash size={15} /> {t("checksum")}</h3>
                {checksum ? (
                  <div className="checksum-row">
                    <span className="badge">{checksum.algorithm}</span>
                    <code className="mono break grow">{checksum.value}</code>
                    <button className="btn sm" onClick={async () => {
                      const ok = await copyText(checksum.value);
                      toast(ok ? t("copied") : t("copyFailed"), ok);
                    }}>
                      <Copy size={14} /> {t("checksumCopy")}
                    </button>
                  </div>
                ) : (
                  <button className="btn" disabled={checksumBusy} onClick={() => void computeChecksum()}>
                    <Hash size={15} /> {t("checksumCompute")}
                  </button>
                )}
              </div>
            )}

            {canWrite && bits && (
              <div className="props-section">
                <h3 className="props-title">{t("chmodTitle")}</h3>
                <div className="chmod-grid" role="group" aria-label={t("chmodTitle")}>
                  <span />
                  {perms.map((p) => <span key={p} className="muted small chmod-head">{p}</span>)}
                  {groups.map((g, gi) => (
                    <Fragment key={g}>
                      <span className="strong">{g}</span>
                      {perms.map((p, pi) => {
                        const idx = gi * 3 + pi;
                        return (
                          <label key={`${g}-${p}`} className="chmod-cell">
                            <input
                              type="checkbox" className="row-check" checked={bits[idx]}
                              aria-label={`${g} ${p}`}
                              onChange={(e) => setBit(idx, e.target.checked)}
                            />
                          </label>
                        );
                      })}
                    </Fragment>
                  ))}
                </div>
                <div className="chmod-actions">
                  <Field label={t("permOctal")} error={octalError}>
                    <input
                      className="input mono chmod-octal" value={octal} maxLength={3}
                      inputMode="numeric" aria-invalid={Boolean(octalError)}
                      onChange={(e) => setOctalValue(e.target.value)}
                    />
                  </Field>
                  <button className="btn primary" disabled={busy} onClick={() => void applyChmod()}>
                    {t("chmodApply")}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </ListState>
      <div className="modal-actions">
        <button className="btn primary" onClick={onClose}>{t("close")}</button>
      </div>
    </Modal>
  );
}
