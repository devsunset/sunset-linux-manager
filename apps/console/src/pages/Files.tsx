import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronRight, Copy, Download, Eye,
  File as FileIcon, FileImage, FileText, Folder, FolderPlus, Home, LayoutGrid,
  List, MoreVertical, Move, Pencil, RefreshCw, Search, Share2, TerminalSquare, Trash2, Upload,
} from "lucide-react";
import { del, errMsg, fmtBytes, fmtDate, get, post, put, qs, uploadFile } from "../api";
import type { FileItem, FileList as FileListData, ShareItem } from "../types";
import { Empty, Field, Modal, Pagination, Skeleton, copyText, useApp, useDebounced } from "../ui";

const PAGE_SIZE = 24;
const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const TEXT_EXT = new Set([
  "txt", "md", "json", "js", "ts", "tsx", "jsx", "css", "html", "xml", "yml", "yaml",
  "toml", "ini", "conf", "sh", "py", "go", "rs", "java", "c", "h", "cpp", "log", "csv", "env",
]);
const extOf = (item: FileItem) => (item.ext || item.name.split(".").pop() || "").toLowerCase().replace(/^\./, "");
const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

type SortKey = "name" | "size" | "mtime";
type ModalState =
  | { kind: "mkdir" }
  | { kind: "rename"; item: FileItem }
  | { kind: "copy" | "move"; item: FileItem }
  | { kind: "preview"; item: FileItem }
  | { kind: "edit"; item: FileItem }
  | { kind: "share"; item: FileItem }
  | null;

interface UploadJob { name: string; pct: number; done: boolean; error?: string }

export default function Files() {
  const { t, lang, toast, confirm, can } = useApp();
  const canWrite = can("files.write");
  const canShare = can("files.share");
  const canTerminal = can("terminal.use");

  const [path, setPath] = useState("");
  const [q, setQ] = useState("");
  const dq = useDebounced(q);
  const [sort, setSort] = useState<SortKey>("name");
  const [order, setOrder] = useState<"asc" | "desc">("asc");
  const [page, setPage] = useState(1);
  const [view, setView] = useState<"list" | "grid">(
    () => (localStorage.getItem("slm-files-view") === "grid" ? "grid" : "list"),
  );
  const [data, setData] = useState<FileListData | null>(null);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<ModalState>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<UploadJob[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await get<FileListData>(
        `/api/files${qs({ path, q: dq, sort, order, page, pageSize: PAGE_SIZE })}`,
      );
      setData(r);
    } catch (e) { toast(errMsg(e), false); }
    finally { setLoading(false); }
  }, [path, dq, sort, order, page, toast]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setPage(1); }, [path, dq, sort, order]);
  useEffect(() => {
    const close = () => setMenuFor(null);
    window.addEventListener("click", close);
    return () => window.removeEventListener("click", close);
  }, []);

  const openDir = (p: string) => { setPath(p); setQ(""); };
  const crumbs = path ? path.split("/") : [];

  const doUpload = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    for (const f of list) {
      setUploads((p) => [...p, { name: f.name, pct: 0, done: false }]);
      try {
        await uploadFile(path, f, (pct) =>
          setUploads((p) => p.map((u) => (u.name === f.name && !u.done ? { ...u, pct } : u))));
        setUploads((p) => p.map((u) => (u.name === f.name ? { ...u, pct: 100, done: true } : u)));
        toast(t("uploadDone", { name: f.name }));
      } catch (e) {
        setUploads((p) => p.map((u) => (u.name === f.name ? { ...u, done: true, error: errMsg(e) } : u)));
        toast(t("uploadFailed", { name: f.name, error: errMsg(e) }), false);
      }
    }
    setTimeout(() => setUploads((p) => p.filter((u) => !u.done || u.error)), 4000);
    await load();
  };

  const remove = async (item: FileItem) => {
    setMenuFor(null);
    if (!(await confirm(t("deleteFileQ", { name: item.name }), t("deleteFileDesc")))) return;
    try {
      await del(`/api/files${qs({ path: item.path })}`);
      toast(t("deleted"));
      await load();
    } catch (e) { toast(errMsg(e), false); }
  };

  const toggleSort = (key: SortKey) => {
    if (sort === key) setOrder(order === "asc" ? "desc" : "asc");
    else { setSort(key); setOrder("asc"); }
  };

  const iconFor = (item: FileItem, size = 18) => {
    if (item.type === "dir") return <Folder size={size} className="file-icon dir" />;
    const ext = extOf(item);
    if (IMAGE_EXT.has(ext)) return <FileImage size={size} className="file-icon img" />;
    if (TEXT_EXT.has(ext)) return <FileText size={size} className="file-icon txt" />;
    return <FileIcon size={size} className="file-icon" />;
  };

  const actionsMenu = (item: FileItem) => (
    <div className="row-menu-wrap" onClick={(e) => e.stopPropagation()}>
      <button
        className="icon-btn" aria-label={t("actions")} aria-haspopup="menu"
        onClick={() => setMenuFor(menuFor === item.path ? null : item.path)}
      >
        <MoreVertical size={17} />
      </button>
      {menuFor === item.path && (
        <div className="row-menu" role="menu">
          {item.type === "dir" ? (
            <button onClick={() => { setMenuFor(null); openDir(item.path); }}>
              <Folder size={15} /> {t("folder")}
            </button>
          ) : (
            <>
              <button onClick={() => { setMenuFor(null); setModal({ kind: "preview", item }); }}>
                <Eye size={15} /> {t("preview")}
              </button>
              <a href={`/api/files/download${qs({ path: item.path })}`} download onClick={() => setMenuFor(null)}>
                <Download size={15} /> {t("download")}
              </a>
              {canWrite && TEXT_EXT.has(extOf(item)) && (
                <button onClick={() => { setMenuFor(null); setModal({ kind: "edit", item }); }}>
                  <Pencil size={15} /> {t("editText")}
                </button>
              )}
            </>
          )}
          {canShare && item.type === "file" && (
            <button onClick={() => { setMenuFor(null); setModal({ kind: "share", item }); }}>
              <Share2 size={15} /> {t("share")}
            </button>
          )}
          {canWrite && (
            <>
              <button onClick={() => { setMenuFor(null); setModal({ kind: "rename", item }); }}>
                <Pencil size={15} /> {t("rename")}
              </button>
              <button onClick={() => { setMenuFor(null); setModal({ kind: "copy", item }); }}>
                <Copy size={15} /> {t("copy")}
              </button>
              <button onClick={() => { setMenuFor(null); setModal({ kind: "move", item }); }}>
                <Move size={15} /> {t("move")}
              </button>
              <button className="danger-text" onClick={() => void remove(item)}>
                <Trash2 size={15} /> {t("delete")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  return (
    <section
      onDragOver={(e) => { if (canWrite) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        if (canWrite) void doUpload(e.dataTransfer.files);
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
                onChange={(e) => { if (e.target.files) void doUpload(e.target.files); e.target.value = ""; }}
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
          <button className="btn" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={15} className={loading ? "spin" : ""} /> {t("refresh")}
          </button>
        </div>
      </div>

      <nav className="breadcrumb card" aria-label="breadcrumb">
        <button className={path === "" ? "crumb current" : "crumb"} onClick={() => openDir("")}>
          <Home size={15} /> {t("root")}
        </button>
        {crumbs.map((c, i) => {
          const p = crumbs.slice(0, i + 1).join("/");
          return (
            <span key={p} className="crumb-wrap">
              <ChevronRight size={14} className="muted" />
              <button className={i === crumbs.length - 1 ? "crumb current" : "crumb"} onClick={() => openDir(p)}>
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
        <select
          className="input select-auto" value={sort} aria-label={t("sortName")}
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
        <div className="seg" role="group" aria-label={t("listView")}>
          <button
            className={view === "list" ? "seg-btn active" : "seg-btn"} aria-label={t("listView")}
            onClick={() => { setView("list"); localStorage.setItem("slm-files-view", "list"); }}
          ><List size={16} /></button>
          <button
            className={view === "grid" ? "seg-btn active" : "seg-btn"} aria-label={t("gridView")}
            onClick={() => { setView("grid"); localStorage.setItem("slm-files-view", "grid"); }}
          ><LayoutGrid size={16} /></button>
        </div>
      </div>

      {dragging && <div className="drop-overlay">{t("dropHere")}</div>}
      {uploads.length > 0 && (
        <div className="card upload-list">
          {uploads.map((u, i) => (
            <div key={`${u.name}-${i}`} className="upload-row">
              <span className="break">{t("uploading")}: {u.name}</span>
              <div className="meter grow"><div style={{ width: `${u.pct}%` }} /></div>
              <span className="muted nowrap">{u.error ? u.error : `${u.pct}%`}</span>
            </div>
          ))}
        </div>
      )}

      {loading && !data ? <Skeleton /> : !data || data.items.length === 0 ? (
        <Empty text={t("empty")} />
      ) : view === "list" ? (
        <div className="table-wrap card">
          <table className="table files-table">
            <thead>
              <tr>
                <th><button className="th-btn" onClick={() => toggleSort("name")}>{t("name")}{sort === "name" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                <th className="num"><button className="th-btn" onClick={() => toggleSort("size")}>{t("size")}{sort === "size" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                <th><button className="th-btn" onClick={() => toggleSort("mtime")}>{t("modified")}{sort === "mtime" ? (order === "asc" ? " ↑" : " ↓") : ""}</button></th>
                <th className="actions-col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {data.parent !== null && data.parent !== undefined && path !== "" && (
                <tr className="clickable" onClick={() => openDir(data.parent ?? "")}>
                  <td><span className="file-name"><Folder size={18} className="file-icon dir" /> .. <span className="muted">({t("parentFolder")})</span></span></td>
                  <td className="num">-</td><td>-</td><td />
                </tr>
              )}
              {data.items.map((item) => (
                <tr
                  key={item.path} className="clickable"
                  onClick={() => (item.type === "dir" ? openDir(item.path) : setModal({ kind: "preview", item }))}
                >
                  <td><span className="file-name">{iconFor(item)}<span className="break">{item.name}</span></span></td>
                  <td className="num nowrap">{item.type === "dir" ? "-" : fmtBytes(item.size)}</td>
                  <td className="nowrap">{fmtDate(item.mtime, lang)}</td>
                  <td className="actions-col">{actionsMenu(item)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="file-grid">
          {data.items.map((item) => (
            <div
              key={item.path} className="card file-card clickable"
              onClick={() => (item.type === "dir" ? openDir(item.path) : setModal({ kind: "preview", item }))}
            >
              <div className="file-card-top">{iconFor(item, 34)}{actionsMenu(item)}</div>
              <div className="file-card-name break">{item.name}</div>
              <div className="muted small">
                {item.type === "dir" ? t("folder") : fmtBytes(item.size)} · {fmtDate(item.mtime, lang)}
              </div>
            </div>
          ))}
        </div>
      )}
      <Pagination page={page} total={data?.total ?? 0} pageSize={PAGE_SIZE} onPage={setPage} />

      {modal?.kind === "mkdir" && (
        <NameModal
          title={t("newFolder")} label={t("folderName")} initial=""
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            await post("/api/files/mkdir", { path: joinPath(path, name) });
            toast(t("created"));
            setModal(null);
            await load();
          }}
        />
      )}
      {modal?.kind === "rename" && (
        <NameModal
          title={t("rename")} label={t("newName")} initial={modal.item.name}
          onClose={() => setModal(null)}
          onSubmit={async (name) => {
            const dir = modal.item.path.includes("/")
              ? modal.item.path.slice(0, modal.item.path.lastIndexOf("/")) : "";
            await post("/api/files/rename", { from: modal.item.path, to: joinPath(dir, name) });
            toast(t("saved"));
            setModal(null);
            await load();
          }}
        />
      )}
      {(modal?.kind === "copy" || modal?.kind === "move") && (
        <NameModal
          title={modal.kind === "copy" ? t("copy") : t("move")} label={t("destPath")}
          initial={modal.item.path} allowSlash
          onClose={() => setModal(null)}
          onSubmit={async (dest) => {
            await post(`/api/files/${modal.kind}`, { from: modal.item.path, to: dest });
            toast(t("saved"));
            setModal(null);
            await load();
          }}
        />
      )}
      {modal?.kind === "preview" && (
        <PreviewModal item={modal.item} onClose={() => setModal(null)}
          onEdit={canWrite && TEXT_EXT.has(extOf(modal.item))
            ? () => setModal({ kind: "edit", item: modal.item }) : undefined} />
      )}
      {modal?.kind === "edit" && (
        <EditorModal item={modal.item} onClose={() => setModal(null)} onSaved={load} />
      )}
      {modal?.kind === "share" && (
        <ShareModal item={modal.item} onClose={() => setModal(null)} />
      )}
    </section>
  );
}

function NameModal({
  title, label, initial, allowSlash, onClose, onSubmit,
}: {
  title: string; label: string; initial: string; allowSlash?: boolean;
  onClose: () => void; onSubmit: (value: string) => Promise<void>;
}) {
  const { t, toast } = useApp();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const v = value.trim();
    if (!v) { setError(t("required")); return; }
    if (!allowSlash && (v.includes("/") || v === "." || v === "..")) { setError(t("invalidName")); return; }
    setBusy(true);
    try { await onSubmit(v); }
    catch (e) { toast(errMsg(e), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={label} error={error}>
          <input className="input" value={value} autoFocus onChange={(e) => { setValue(e.target.value); setError(""); }} />
        </Field>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>{t("cancel")}</button>
          <button type="submit" className="btn primary" disabled={busy}>{t("confirm")}</button>
        </div>
      </form>
    </Modal>
  );
}

function PreviewModal({ item, onClose, onEdit }: { item: FileItem; onClose: () => void; onEdit?: () => void }) {
  const { t, toast } = useApp();
  const ext = extOf(item);
  const isImage = IMAGE_EXT.has(ext);
  const isText = TEXT_EXT.has(ext);
  const [text, setText] = useState<string | null>(null);

  useEffect(() => {
    if (!isText) return;
    get<{ content: string }>(`/api/files/content${qs({ path: item.path })}`)
      .then((r) => setText(r.content))
      .catch((e) => toast(errMsg(e), false));
  }, [item.path, isText, toast]);

  return (
    <Modal title={item.name} onClose={onClose} wide>
      {isImage ? (
        <img className="preview-img" src={`/api/files/preview${qs({ path: item.path })}`} alt={item.name} />
      ) : isText ? (
        text === null ? <Skeleton rows={4} /> : <pre className="preview-text">{text}</pre>
      ) : (
        <Empty text={t("previewUnsupported")} />
      )}
      <div className="modal-actions">
        {onEdit && <button className="btn" onClick={onEdit}><Pencil size={15} /> {t("editText")}</button>}
        <a className="btn" href={`/api/files/download${qs({ path: item.path })}`} download>
          <Download size={15} /> {t("download")}
        </a>
        <button className="btn primary" onClick={onClose}>{t("close")}</button>
      </div>
    </Modal>
  );
}

function EditorModal({ item, onClose, onSaved }: { item: FileItem; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t, toast } = useApp();
  const [content, setContent] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    get<{ content: string }>(`/api/files/content${qs({ path: item.path })}`)
      .then((r) => setContent(r.content))
      .catch((e) => { toast(errMsg(e), false); onClose(); });
  }, [item.path, toast, onClose]);

  const save = async () => {
    if (content === null) return;
    setBusy(true);
    try {
      await put("/api/files/content", { path: item.path, content });
      toast(t("editorSaved"));
      onClose();
      await onSaved();
    } catch (e) { toast(errMsg(e), false); }
    finally { setBusy(false); }
  };

  return (
    <Modal title={`${t("editText")} · ${item.name}`} onClose={onClose} wide>
      {content === null ? <Skeleton rows={6} /> : (
        <textarea
          className="input editor" value={content} spellCheck={false}
          onChange={(e) => setContent(e.target.value)} aria-label={item.name}
        />
      )}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>{t("cancel")}</button>
        <button className="btn primary" disabled={busy || content === null} onClick={() => void save()}>
          {t("save")}
        </button>
      </div>
    </Modal>
  );
}

function ShareModal({ item, onClose }: { item: FileItem; onClose: () => void }) {
  const { t, toast } = useApp();
  const [days, setDays] = useState("");
  const [password, setPassword] = useState("");
  const [result, setResult] = useState<ShareItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    const d = days.trim() === "" ? undefined : Number(days);
    if (d !== undefined && (!Number.isFinite(d) || d <= 0)) { setError(t("invalidName")); return; }
    setBusy(true);
    try {
      const r = await post<{ item?: ShareItem } & Partial<ShareItem>>("/api/shares", {
        path: item.path,
        ...(d !== undefined ? { expiresInDays: d } : {}),
        ...(password ? { password } : {}),
      });
      const share = (r.item ?? r) as ShareItem;
      setResult(share);
      toast(t("shareCreated"));
    } catch (e) { toast(errMsg(e), false); }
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
            <input className="input" type="number" min="1" value={days}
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
