// spec/cloud/services/google/drive.md, "Story: List, search, read, stream and export Drive files safely within bounds"
import type { FakeAnswer, FakeHandler, FakeRequest } from "../fakes.ts";

export interface DriveFakeState {
  readonly requests: Array<{ readonly method: string; readonly path: string; readonly query: string; readonly body: string }>;
  readonly files: Map<string, Record<string, unknown>>;
  readonly blobs: Map<string, Uint8Array>;
  readonly drives: Map<string, Record<string, unknown>>;
  readonly permissions: Map<string, Array<Record<string, unknown>>>;
  readonly comments: Map<string, Array<Record<string, unknown>>>;
  readonly revisions: Map<string, Array<Record<string, unknown>>>;
  readonly proposals: Map<string, Array<Record<string, unknown>>>;
  readonly docRevisions: Map<string, string>;
  readonly slideRevisions: Map<string, string>;
  readonly uploads: Map<string, { readonly totalBytes: number; readonly name: string; readonly mimeType: string; uploadedBytes: number }>;
  exportTooLarge?: "provider" | "body";
  aboutRedirectLocation?: string;
  downloadLocation?: string;
  uploadLocation?: string;
  probeLocation?: string;
  abuseFileId: string | null;
  contentRangeOverride?: string;
  onBeforeReply?: (request: FakeRequest) => void | Promise<void>;
  rateLimitOnce: boolean;
}

export function createDriveFakeState(): DriveFakeState {
  const files = new Map<string, Record<string, unknown>>([
    ["doc_1", { id: "doc_1", name: "Roadmap", mimeType: "application/vnd.google-apps.document", headRevisionId: "rev_1", parents: ["root"], trashed: false, starred: false }],
    ["sheet_1", { id: "sheet_1", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet", headRevisionId: "srev_1", parents: ["root"], trashed: false, starred: false }],
    ["slide_1", { id: "slide_1", name: "Pitch Deck", mimeType: "application/vnd.google-apps.presentation", headRevisionId: "prev_1", parents: ["root"], trashed: false, starred: false }],
    ["bin_1", { id: "bin_1", name: "Notes.txt", mimeType: "text/plain", headRevisionId: "brev_1", parents: ["root"], trashed: false, starred: false, size: "11" }],
    ["shared_file", { id: "shared_file", name: "Team Brief", mimeType: "text/plain", driveId: "drv_restricted", capabilities: { canDelete: false, canDeleteChildren: false } }],
    ["shared_org_file", { id: "shared_org_file", name: "Org Brief", mimeType: "text/plain", driveId: "drv_org", capabilities: { canDelete: true, canDeleteChildren: true } }]
  ]);
  const blobs = new Map<string, Uint8Array>([
    ["bin_1", new TextEncoder().encode("hello world")]
  ]);
  const drives = new Map<string, Record<string, unknown>>([
    ["drv_org", { id: "drv_org", name: "Engineering", capabilities: { canDeleteChildren: true, canAddChildren: true } }],
    ["drv_restricted", { id: "drv_restricted", name: "Read Only Team", capabilities: { canDeleteChildren: false, canAddChildren: false } }]
  ]);
  return {
    requests: [],
    files,
    blobs,
    drives,
    permissions: new Map([["doc_1", [
      { id: "perm_owner", type: "user", role: "owner", emailAddress: "drive@example.com" },
      { id: "perm_public", type: "anyone", role: "reader" }
    ]]]),
    comments: new Map([["doc_1", [{ id: "cmt_1", content: "Looks good", resolved: false, replies: [] }]]]),
    revisions: new Map([["doc_1", [{ id: "rev_1", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-01T10:00:00Z" }]]]),
    proposals: new Map([["doc_1", [{ proposalId: "prop_1", fileId: "doc_1", requesterEmailAddress: "guest@example.org", rolesAndViews: [{ role: "reader" }] }]]]),
    docRevisions: new Map([["doc_1", "rev_1"]]),
    slideRevisions: new Map([["slide_1", "prev_1"]]),
    uploads: new Map(),
    abuseFileId: null,
    rateLimitOnce: false
  };
}

function jsonBodyOf(request: FakeRequest): Record<string, unknown> {
  try {
    return request.body.trim() === "" ? {} : JSON.parse(request.body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function mountGoogleDrive(state: DriveFakeState, originOf: () => string): FakeHandler {
  return async (request: FakeRequest): Promise<FakeAnswer | undefined> => {
    const path = request.path;
    if (!path.startsWith("/drive/v3/") && !path.startsWith("/upload/drive/v3/") && !path.startsWith("/v1/documents/") && !path.startsWith("/v4/spreadsheets/") && !path.startsWith("/v1/presentations/") && !path.startsWith("/downloads/") && !path.startsWith("/thumbs/") && !path.startsWith("/upload-sessions/")) {
      return undefined;
    }
    state.requests.push({ method: request.method, path, query: request.query.toString(), body: request.body });
    if (state.onBeforeReply !== undefined) await state.onBeforeReply(request);
    if (state.rateLimitOnce) {
      state.rateLimitOnce = false;
      return { status: 429, headers: { "retry-after": "0" }, body: { error: { code: 429, message: "Rate limit" } } };
    }
    const base = `${originOf()}/google/api`;
    if (request.method === "GET" && path === "/drive/v3/about") {
      if (state.aboutRedirectLocation !== undefined) {
        return { status: 302, headers: { location: state.aboutRedirectLocation }, body: {} };
      }
      return { status: 200, body: { user: { displayName: "Ada", emailAddress: "drive@example.com", me: true }, storageQuota: { limit: "16106127360", usage: "1024", usageInDrive: "1024", usageInDriveTrash: "0" }, canCreateDrives: true, folderColorPalette: ["#4285f4"], exportFormats: {}, importFormats: {} } };
    }
    if (request.method === "GET" && path === "/drive/v3/drives") {
      return { status: 200, body: { drives: [...state.drives.values()] } };
    }
    const singleDrive = /^\/drive\/v3\/drives\/([^/]+)$/.exec(path);
    if (request.method === "GET" && singleDrive !== null) {
      const found = state.drives.get(singleDrive[1] ?? "");
      return found === undefined ? { status: 404, body: { error: { code: 404 } } } : { status: 200, body: found };
    }
    if (request.method === "GET" && path === "/drive/v3/files") {
      const pageSize = Number(request.query.get("pageSize") ?? "25");
      return { status: 200, body: { files: [...state.files.values()].slice(0, pageSize), incompleteSearch: false } };
    }
    if (request.method === "POST" && path === "/drive/v3/files") {
      const body = jsonBodyOf(request);
      const id = `created_${state.files.size + 1}`;
      const record = { id, ...body };
      state.files.set(id, record);
      return { status: 200, body: record };
    }
    if (request.method === "DELETE" && path === "/drive/v3/files/trash") {
      return { status: 204 };
    }
    if (request.method === "POST" && path === "/upload/drive/v3/files") {
      const uploadType = request.query.get("uploadType");
      if (uploadType === "resumable") {
        const body = jsonBodyOf(request);
        const sid = `sess_${state.uploads.size + 1}`;
        const totalBytes = Number(request.headers["x-upload-content-length"] ?? "0");
        const mimeType = String(request.headers["x-upload-content-type"] ?? "application/octet-stream");
        const name = typeof body.name === "string" ? body.name : "upload.bin";
        state.uploads.set(sid, { totalBytes, name, mimeType, uploadedBytes: 0 });
        return { status: 200, headers: { location: state.uploadLocation ?? `${base}/upload-sessions/${sid}` }, body: {} };
      }
      const id = `uploaded_${state.files.size + 1}`;
      const record = { id, name: "uploaded.txt", mimeType: "text/plain", headRevisionId: "urev_1" };
      state.files.set(id, record);
      return { status: 200, body: record };
    }
    const uploadPatch = /^\/upload\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (request.method === "PATCH" && uploadPatch !== null) {
      const id = uploadPatch[1] ?? "";
      const existing = state.files.get(id);
      if (existing === undefined) return { status: 404, body: { error: { code: 404 } } };
      const prevRev = typeof existing.headRevisionId === "string" ? existing.headRevisionId : "r";
      const updated = { ...existing, headRevisionId: `${prevRev}_next` };
      state.files.set(id, updated);
      return { status: 200, body: updated };
    }
    const sessionPut = /^\/upload-sessions\/([^/]+)$/.exec(path);
    if (request.method === "PUT" && sessionPut !== null) {
      const sid = sessionPut[1] ?? "";
      const sess = state.uploads.get(sid);
      if (sess === undefined) return { status: 404, body: { error: { code: 404 } } };
      const range = String(request.headers["content-range"] ?? "");
      if (range.startsWith("bytes */")) {
        if (state.probeLocation) return { status: 308, headers: { location: state.probeLocation } };
        return { status: 308, headers: sess.uploadedBytes > 0 ? { range: `bytes=0-${sess.uploadedBytes - 1}` } : {} };
      }
      const matched = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
      if (matched === null) return { status: 400, body: { error: { code: 400 } } };
      const end = Number(matched[2]);
      const total = Number(matched[3]);
      sess.uploadedBytes = end + 1;
      if (sess.uploadedBytes < total) {
        return { status: 308, headers: { range: `bytes=0-${end}` } };
      }
      const id = `resumable_${state.files.size + 1}`;
      const record = { id, name: sess.name, mimeType: sess.mimeType, size: String(total) };
      state.files.set(id, record);
      return { status: 200, body: record };
    }
    const exportMatch = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path);
    if (request.method === "GET" && exportMatch !== null) {
      if (state.exportTooLarge === "provider") {
        return { status: 403, body: { error: { code: 403, errors: [{ reason: "exportSizeLimitExceeded" }] } } };
      }
      return { status: 200, headers: { "content-type": request.query.get("mimeType") ?? "application/pdf" }, body: state.exportTooLarge === "body" ? "x".repeat(10 * 1024 * 1024 + 1) : "%PDF-exported" };
    }
    const downloadLro = /^\/drive\/v3\/files\/([^/]+)\/download$/.exec(path);
    if (request.method === "POST" && downloadLro !== null) {
      const id = downloadLro[1] ?? "";
      return { status: 200, body: { name: `operations/op_${id}`, done: true, response: { downloadUri: `${base}/downloads/${id}` } } };
    }
    const downloadFetch = /^\/downloads\/([^/]+)$/.exec(path);
    if (request.method === "GET" && downloadFetch !== null) {
      if (state.downloadLocation && !request.query.has("media")) return { status: 302, headers: { location: state.downloadLocation } };
      return { status: 200, headers: { "content-type": "application/pdf" }, body: "%PDF-large-lro" };
    }
    const copyMatch = /^\/drive\/v3\/files\/([^/]+)\/copy$/.exec(path);
    if (request.method === "POST" && copyMatch !== null) {
      const body = jsonBodyOf(request);
      const id = `copy_${copyMatch[1] ?? ""}`;
      const record = { id, name: body.name ?? "Copy", mimeType: body.mimeType ?? "application/vnd.google-apps.document" };
      state.files.set(id, record);
      return { status: 200, body: record };
    }
    const permsList = /^\/drive\/v3\/files\/([^/]+)\/permissions$/.exec(path);
    if (permsList !== null) {
      const id = permsList[1] ?? "";
      if (request.method === "GET") return { status: 200, body: { permissions: state.permissions.get(id) ?? [] } };
      if (request.method === "POST") {
        const perm = { id: `perm_${Date.now()}`, ...jsonBodyOf(request) };
        state.permissions.set(id, [...(state.permissions.get(id) ?? []), perm]);
        return { status: 200, body: perm };
      }
    }
    const permItem = /^\/drive\/v3\/files\/([^/]+)\/permissions\/([^/]+)$/.exec(path);
    if (permItem !== null) {
      const fileId = permItem[1] ?? "";
      const permId = permItem[2] ?? "";
      if (request.method === "GET") {
        const list = state.permissions.get(fileId) ?? [];
        const found = list.find((item) => item.id === permId);
        return found === undefined ? { status: 404, body: { error: { code: 404 } } } : { status: 200, body: found };
      }
      if (request.method === "PATCH") return { status: 200, body: { id: permId, ...jsonBodyOf(request) } };
      if (request.method === "DELETE") return { status: 204 };
    }
    const proposalsList = /^\/drive\/v3\/files\/([^/]+)\/accessproposals$/.exec(path);
    if (request.method === "GET" && proposalsList !== null) {
      return { status: 200, body: { accessProposals: state.proposals.get(proposalsList[1] ?? "") ?? [] } };
    }
    const proposalResolve = /^\/drive\/v3\/files\/([^/]+)\/accessproposals\/([^/:]+):resolve$/.exec(path);
    if (request.method === "POST" && proposalResolve !== null) {
      return { status: 200, body: {} };
    }
    const commentsList = /^\/drive\/v3\/files\/([^/]+)\/comments$/.exec(path);
    if (commentsList !== null) {
      const id = commentsList[1] ?? "";
      if (request.method === "GET") return { status: 200, body: { comments: state.comments.get(id) ?? [] } };
      if (request.method === "POST") {
        const comment = { id: "cmt_new", ...jsonBodyOf(request), replies: [] };
        state.comments.set(id, [...(state.comments.get(id) ?? []), comment]);
        return { status: 200, body: comment };
      }
    }
    const commentItem = /^\/drive\/v3\/files\/([^/]+)\/comments\/([^/]+)$/.exec(path);
    if (commentItem !== null) {
      if (request.method === "PATCH") return { status: 200, body: { id: commentItem[2], ...jsonBodyOf(request) } };
      if (request.method === "DELETE") return { status: 204 };
    }
    const repliesCreate = /^\/drive\/v3\/files\/([^/]+)\/comments\/([^/]+)\/replies$/.exec(path);
    if (request.method === "POST" && repliesCreate !== null) {
      return { status: 200, body: { id: "rep_1", ...jsonBodyOf(request) } };
    }
    const replyItem = /^\/drive\/v3\/files\/([^/]+)\/comments\/([^/]+)\/replies\/([^/]+)$/.exec(path);
    if (replyItem !== null) {
      if (request.method === "PATCH") return { status: 200, body: { id: replyItem[3], ...jsonBodyOf(request) } };
      if (request.method === "DELETE") return { status: 204 };
    }
    const revisionsList = /^\/drive\/v3\/files\/([^/]+)\/revisions$/.exec(path);
    if (request.method === "GET" && revisionsList !== null) {
      return { status: 200, body: { revisions: state.revisions.get(revisionsList[1] ?? "") ?? [] } };
    }
    const revisionItem = /^\/drive\/v3\/files\/([^/]+)\/revisions\/([^/]+)$/.exec(path);
    if (request.method === "GET" && revisionItem !== null) {
      return { status: 200, body: { id: revisionItem[2], mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-12-01T10:00:00Z" } };
    }
    const singleFile = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (singleFile !== null) {
      const id = singleFile[1] ?? "";
      const file = state.files.get(id);
      if (file === undefined) return { status: 404, body: { error: { code: 404 } } };
      if (request.method === "GET") {
        if (request.query.get("alt") === "media") {
          if (state.abuseFileId === id && request.query.get("acknowledgeAbuse") !== "true") {
            return { status: 403, body: { error: { code: 403, errors: [{ reason: "cannotDownloadAbusiveFile" }] } } };
          }
          const rawBytes = state.blobs.get(id) ?? new TextEncoder().encode("binary");
          const fileMime = typeof file.mimeType === "string" ? file.mimeType : "application/octet-stream";
          const rangeHeader = request.headers["range"];
          if (typeof rangeHeader === "string") {
            const matched = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
            if (matched !== null) {
              const start = Number(matched[1]);
              const end = Math.min(Number(matched[2]), rawBytes.byteLength - 1);
              const slice = rawBytes.slice(start, end + 1);
              return {
                status: 206,
                headers: { "content-type": fileMime, "content-range": state.contentRangeOverride ?? `bytes ${start}-${end}/${rawBytes.byteLength}` },
                body: new TextDecoder().decode(slice)
              };
            }
          }
          return { status: 200, headers: { "content-type": fileMime }, body: new TextDecoder().decode(rawBytes) };
        }
        return { status: 200, body: file };
      }
      if (request.method === "PATCH") {
        const updated = { ...file, ...jsonBodyOf(request) };
        state.files.set(id, updated);
        return { status: 200, body: updated };
      }
      if (request.method === "DELETE") {
        state.files.delete(id);
        return { status: 204 };
      }
    }
    const docGet = /^\/v1\/documents\/([^/:]+)$/.exec(path);
    if (request.method === "GET" && docGet !== null) {
      const id = docGet[1] ?? "";
      return { status: 200, body: { documentId: id, title: "Roadmap", revisionId: state.docRevisions.get(id) ?? "rev_1", tabs: [{ tabProperties: { tabId: "t1", title: "Main" } }] } };
    }
    const docBatch = /^\/v1\/documents\/([^/:]+):batchUpdate$/.exec(path);
    if (request.method === "POST" && docBatch !== null) {
      const id = docBatch[1] ?? "";
      const body = jsonBodyOf(request);
      const wc = body.writeControl as { readonly requiredRevisionId?: string } | undefined;
      const current = state.docRevisions.get(id) ?? "rev_1";
      if (wc?.requiredRevisionId !== current) {
        return { status: 400, body: { error: { code: 400, status: "FAILED_PRECONDITION", message: "Revision mismatch" } } };
      }
      const nextRev = `${current}_next`;
      state.docRevisions.set(id, nextRev);
      return { status: 200, body: { documentId: id, writeControl: { requiredRevisionId: nextRev }, replies: [{}] } };
    }
    const sheetGet = /^\/v4\/spreadsheets\/([^/:]+)$/.exec(path);
    if (request.method === "GET" && sheetGet !== null) {
      return { status: 200, body: { spreadsheetId: sheetGet[1], properties: { title: "Budget" }, sheets: [{ properties: { sheetId: 0, title: "Sheet1" } }] } };
    }
    const sheetBatchGet = /^\/v4\/spreadsheets\/([^/:]+)\/values:batchGet$/.exec(path);
    if (request.method === "GET" && sheetBatchGet !== null) {
      const ranges = request.query.getAll("ranges");
      return { status: 200, body: { spreadsheetId: sheetBatchGet[1], valueRanges: ranges.map((range) => ({ range, majorDimension: "ROWS", values: [["10", "20"]] })) } };
    }
    const sheetAppend = /^\/v4\/spreadsheets\/([^/]+)\/values\/([^/:]+):append$/.exec(path);
    if (request.method === "POST" && sheetAppend !== null) {
      return { status: 200, body: { spreadsheetId: sheetAppend[1], tableRange: decodeURIComponent(sheetAppend[2] ?? ""), updates: { updatedRows: 1 } } };
    }
    const sheetClear = /^\/v4\/spreadsheets\/([^/]+)\/values\/([^/:]+):clear$/.exec(path);
    if (request.method === "POST" && sheetClear !== null) {
      return { status: 200, body: { spreadsheetId: sheetClear[1], clearedRange: decodeURIComponent(sheetClear[2] ?? "") } };
    }
    const sheetValues = /^\/v4\/spreadsheets\/([^/]+)\/values\/([^/:]+)$/.exec(path);
    if (sheetValues !== null) {
      const range = decodeURIComponent(sheetValues[2] ?? "");
      if (request.method === "GET") return { status: 200, body: { range, majorDimension: "ROWS", values: [["Item", "Cost"], ["Phone", "999"]] } };
      if (request.method === "PUT") return { status: 200, body: { spreadsheetId: sheetValues[1], updatedRange: range, updatedRows: 1, updatedColumns: 2, updatedCells: 2 } };
    }
    const sheetBatch = /^\/v4\/spreadsheets\/([^/:]+):batchUpdate$/.exec(path);
    if (request.method === "POST" && sheetBatch !== null) {
      return { status: 200, body: { spreadsheetId: sheetBatch[1], replies: [{}] } };
    }
    const slideThumb = /^\/v1\/presentations\/([^/]+)\/pages\/([^/]+)\/thumbnail$/.exec(path);
    if (request.method === "GET" && slideThumb !== null) {
      const pageId = slideThumb[2] ?? "";
      return { status: 200, body: { contentUrl: `${base}/thumbs/${pageId}?secret=bearerless`, width: 800, height: 450 } };
    }
    const thumbFetch = /^\/thumbs\/([^/]+)$/.exec(path);
    if (request.method === "GET" && thumbFetch !== null) {
      return { status: 200, headers: { "content-type": "image/png" }, body: "PNGDATA" };
    }
    const slideGet = /^\/v1\/presentations\/([^/:]+)$/.exec(path);
    if (request.method === "GET" && slideGet !== null) {
      const id = slideGet[1] ?? "";
      return { status: 200, body: { presentationId: id, title: "Pitch Deck", revisionId: state.slideRevisions.get(id) ?? "prev_1", slides: [{ objectId: "p1" }], layouts: [{ objectId: "l1", layoutProperties: { displayName: "Title" } }] } };
    }
    const slideBatch = /^\/v1\/presentations\/([^/:]+):batchUpdate$/.exec(path);
    if (request.method === "POST" && slideBatch !== null) {
      const id = slideBatch[1] ?? "";
      const body = jsonBodyOf(request);
      const wc = body.writeControl as { readonly requiredRevisionId?: string } | undefined;
      const current = state.slideRevisions.get(id) ?? "prev_1";
      if (wc?.requiredRevisionId !== current) {
        return { status: 400, body: { error: { code: 400, status: "FAILED_PRECONDITION", message: "Slide revision mismatch" } } };
      }
      const nextRev = `${current}_next`;
      state.slideRevisions.set(id, nextRev);
      return { status: 200, body: { presentationId: id, writeControl: { requiredRevisionId: nextRev }, replies: [{}] } };
    }
    return undefined;
  };
}
