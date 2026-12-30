import { parseRequestJSON } from './input.mjs';
// Both the private Site and the local server call this module after access checks.
const PAGE_SIZE = 500
const UPLOAD_LIMIT = 95 * 1024 * 1024
const COS_PART_SIZE = 16 * 1024 * 1024
const COS_PART_COUNT = 1280
const encoder = new TextEncoder()
const mimeByExtension = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", avif: "image/avif",
  gif: "image/gif", svg: "image/svg+xml", psd: "image/vnd.adobe.photoshop", pdf: "application/pdf",
  zip: "application/zip", json: "application/json", txt: "text/plain", mp4: "video/mp4",
  glb: "model/gltf-binary", gltf: "model/gltf+json"
}

export class ApiError extends Error {
  constructor(status, message, remediation) {
    super(message)
    this.status = status
    this.remediation = remediation
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } })
}

function fileInfo(key, size, modified, contentType) {
  const name = key.split("/").pop() || key
  const extension = name.split(".").at(-1).toLowerCase()
  const type = contentType || (Object.hasOwn(mimeByExtension, extension) ? mimeByExtension[extension] : "application/octet-stream")
  return { key, name, size: Number(size), modified: new Date(modified).toISOString(), type }
}

function encoded(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase())
}

function attachmentName(key) {
  const name = (key.split("/").pop() || "file").replace(/[\u0000-\u001f\u007f\\/]/g, "_")
  return "attachment; filename=\"download\"; filename*=UTF-8''" + encoded(name)
}

function download(key, body, size) {
  const headers = new Headers({
    "Content-Disposition": attachmentName(key),
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store"
  })
  if (size !== null && size !== undefined) headers.set("Content-Length", String(size))
  return new Response(body, { headers })
}

function conflict() {
  return new ApiError(409, "同一路径已有同名文件。请更改文件名或选择其他目录。")
}

async function r2List(bucket, cursor) {
  const page = await bucket.list({ limit: PAGE_SIZE, include: ["httpMetadata"], ...(cursor ? { cursor } : {}) })
  return {
    files: page.objects.map(o => fileInfo(o.key, o.size, o.uploaded, o.httpMetadata?.contentType)),
    truncated: Boolean(page.truncated),
    cursor: page.truncated ? page.cursor : null
  }
}

function s3Config(env) {
  const fields = ["S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]
  if (!fields.some(key => env[key])) return null
  if (fields.some(key => !env[key])) throw new ApiError(503, "已有存储桶的连接配置尚未填完整。")
  let endpoint
  try { endpoint = new URL(env.S3_ENDPOINT) } catch { throw new ApiError(503, "存储服务地址格式错误。") }
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new ApiError(503, "请将存储服务地址设置为 HTTPS Endpoint。")
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(env.S3_BUCKET)) throw new ApiError(503, "存储桶名称无效。")
  if (env.S3_VIRTUAL_HOSTED === "true") endpoint.hostname = env.S3_BUCKET + "." + endpoint.hostname
  else endpoint.pathname = endpoint.pathname.replace(/\/$/, "") + "/" + env.S3_BUCKET
  return {
    endpoint, region: env.S3_REGION, id: env.S3_ACCESS_KEY_ID,
    secret: env.S3_SECRET_ACCESS_KEY, token: env.S3_SESSION_TOKEN
  }
}

export function hex(bytes) {
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("")
}

export async function hmac(key, text, hash = "SHA-256") {
  const signingKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"])
  return crypto.subtle.sign("HMAC", signingKey, encoder.encode(text))
}

async function s3Request(config, method, key, params = {}, options = {}) {
  // WHATWG URLs resolve stand-alone dots, so never risk signing a different existing object.
  if (key?.split("/").some(s => s === "." || s === "..")) {
    throw new ApiError(400, "此对象路径包含独立的点目录，请在存储供应商控制台中管理。")
  }
  const url = new URL(config.endpoint)
  url.pathname = url.pathname.replace(/\/$/, "") + (key === null ? "/" : "/" + key.split("/").map(encoded).join("/"))
  const query = Object.keys(params).sort().map(k => encoded(k) + "=" + encoded(params[k])).join("&")
  url.search = query
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, "")
  const day = timestamp.slice(0, 8)
  const payload = method === "PUT" ? "UNSIGNED-PAYLOAD" : "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  const headers = new Headers(options.headers)
  headers.set("x-amz-content-sha256", payload)
  headers.set("x-amz-date", timestamp)
  if (config.token) headers.set("x-amz-security-token", config.token)
  const names = [...headers.keys(), "host"].filter(k => k !== "content-length").sort()
  const signedNames = names.join(";")
  const canonicalHeaders = names.map(k => k + ":" + (k === "host" ? url.host : headers.get(k).trim().replace(/\s+/g, " ")) + "\n").join("")
  const canonical = [method, url.pathname, query, canonicalHeaders, signedNames, payload].join("\n")
  const digest = hex(await crypto.subtle.digest("SHA-256", encoder.encode(canonical)))
  const scope = [day, config.region, "s3", "aws4_request"].join("/")
  const kDate = await hmac(encoder.encode("AWS4" + config.secret), day)
  const kRegion = await hmac(kDate, config.region)
  const kService = await hmac(kRegion, "s3")
  const kSigning = await hmac(kService, "aws4_request")
  const signature = hex(await hmac(kSigning, ["AWS4-HMAC-SHA256", timestamp, scope, digest].join("\n")))
  headers.set("Authorization", "AWS4-HMAC-SHA256 Credential=" + config.id + "/" + scope + ", SignedHeaders=" + signedNames + ", Signature=" + signature)
  return fetchObjectStore(url, method, key, headers, options)
}

async function fetchObjectStore(url, method, key, headers, options, cos) {
  const {body, allowNotFound, operation} = options
  const signal = cos?.signal
  const response = await fetch(url.href, { method, headers, body, ...(body ? { duplex: "half" } : {}), redirect: "manual", signal })
  if (response.ok || (allowNotFound && response.status === 404)) return response
  if (cos && operation) {
    throw cosResponseError(response, await cosErrorBody(response), operation, cos, method)
  }
  await response.body?.cancel()
  if (response.status === 412 || response.status === 409) throw conflict()
  if (response.status === 404 && key !== null) throw new ApiError(404, "文件不存在，请刷新文件列表。")
  if (response.status === 403 || response.status === 401) throw new ApiError(403, "存储服务拒绝访问。请核对区域、凭据及存储桶权限。")
  if (response.status === 429 || response.status === 503) throw new ApiError(503, "存储服务繁忙，请稍后重试。")
  throw new ApiError(502, "对象存储请求失败（HTTP " + response.status + "）。请核对服务地址和存储桶配置。")
}

// Never copy provider messages or signing diagnostics into API responses. An error
// XML can include credentials, Authorization, the canonical request and object keys.
async function cosErrorBody(response) {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const decoder = new TextDecoder('utf-8',{fatal:true})
  let remaining = 16 * 1024, text = ""
  try {
    while (remaining > 0) {
      const {value, done} = await reader.read()
      if (done) return text + decoder.decode()
      text += decoder.decode(value.subarray(0, remaining), {stream:true})
      remaining -= value.byteLength
    }
    await reader.cancel()
  } catch { /* The status and COS response headers are still usable. */ }
  return text
}

const timeHint = "请检查工作台服务端时钟与签名有效期。"
const tokenHint = "请用同一批有效的临时密钥和会话令牌更新连接。"
const cosAuthHints = new Map(Object.entries({
  SignatureDoesNotMatch:"请核对连接中的 SecretId 与 SecretKey 是否配对，以及请求路径和请求头的签名。",
  InvalidAccessKeyId:"请核对连接中的 SecretId 在腾讯云是否有效。",
  ExpiredToken:tokenHint, InvalidToken:tokenHint, InvalidSecurityToken:tokenHint,
  RequestTimeTooSkewed:timeHint, "Request has expired":timeHint,
  InvalidObjectState:"请在 COS 控制台检查源文件的存储类别与恢复状态。",
  AccessForbidden:"请核对 COS 的跨域访问规则。",
  "You are denied by bucket referer rule":"请核对存储桶的防盗链规则。"
}))

export function cosResponseError(response, xml, [stage, permission], cos, method) {
  const rawCode = response.headers.get("x-cos-error-code") || xml.match(/<Code>([^<]{1,80})<\/Code>/)?.[1] || ""
  const rawId = response.headers.get("x-cos-request-id") || xml.match(/<RequestId>([^<]{1,160})<\/RequestId>/)?.[1] || ""
  const safe = value => ![cos.id, cos.secret, cos.token].some(secret => secret && (value === secret || (secret.length >= 8 && value.includes(secret))))
  const code = (/^[A-Za-z][A-Za-z0-9]{0,79}$/.test(rawCode) || rawCode === "Request has expired") && safe(rawCode) ? rawCode : ""
  const id = /^[a-zA-Z0-9/+_=-]{1,160}$/.test(rawId) && safe(rawId) ? rawId : ""
  const diagnostic = ["HTTP " + response.status, code, id && "RequestId " + id].filter(Boolean).join("，")
  const failure = (status, hint, remediation) => {
    const error = new ApiError(status, "COS " + stage + "失败（" + diagnostic + "）。" + hint, remediation)
    // A rejected HTTP request can be retried. An error inside a 200 copy
    // receipt requires reconciliation, even if the XML names an auth error.
    error.cosRequestDenied = status === 403 && [400,401,403].includes(response.status)
    return error
  }
  const reason = xml.match(/<Message>\s*([^<]{1,160}?)\.?\s*<\/Message>/)?.[1]
  const authHint = cosAuthHints.get(code) || (code === "AccessDenied" && cosAuthHints.get(reason))
  if (authHint) return failure(403, authHint)
  if (code === "AccessDenied" || (!rawCode && method === "HEAD" && response.status === 403)) {
    const context = !rawCode ? "COS 未提供具体错误码。" : ""
    return failure(403, context + "请核对当前凭据的 CAM 授权、桶策略及临时凭据的授权范围（" + permission + "）。", "cos-cam-policy")
  }
  if ([401,403].includes(response.status)) return failure(403, "请在 COS 控制台核对拒绝原因。此步骤使用 " + permission + "。")
  if (code === "NoSuchBucket") return failure(502, "请核对存储桶全名和地域。")
  if (response.status === 404 && (!code || ["NoSuchKey","NoSuchCopySource","NoSuchUpload"].includes(code))) return failure(404, "对象或分块任务不存在，请刷新文件库。")
  if ([409,412].includes(response.status) || ["PreconditionFailed","KeyAlreadyExists"].includes(code)) return failure(409, "源文件已变化或目标已存在，请刷新核对两个位置。")
  if ([429,503].includes(response.status)) return failure(503, "存储服务繁忙，请稍后重试。")
  return failure(502, "请在 COS 控制台核对请求记录和文件状态。")
}

export function cosConfig(env) {
  const fields = ["COS_BUCKET", "COS_REGION", "COS_SECRET_ID", "COS_SECRET_KEY"]
  if (![...fields, "COS_SESSION_TOKEN"].some(k => env[k])) return null
  if (fields.some(k => !env[k])) throw new ApiError(503, "请在服务端补齐腾讯云 COS 的桶名、地域与访问凭据。")
  if (!/^[a-z0-9][a-z0-9-]*-\d+$/.test(env.COS_BUCKET) || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(env.COS_REGION)) {
    throw new ApiError(503, "请核对 COS 完整桶名（含 APPID）与地域代码。")
  }
  return { host: env.COS_BUCKET + ".cos." + env.COS_REGION + ".myqcloud.com", id: env.COS_SECRET_ID, secret: env.COS_SECRET_KEY, token: env.COS_SESSION_TOKEN }
}

function cosCanonical(values) {
  const entries = Object.entries(values).map(([k, v]) => [encoded(k).toLowerCase(), encoded(v)])
  entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  return { names: entries.map(([k]) => k).join(";"), fields: entries.map(([k, v]) => k + "=" + v).join("&") }
}

export function cosURL(config, key, params) {
  if (key?.split("/").some(s => s === "." || s === "..")) throw new ApiError(400, "含独立点目录的路径请在腾讯云控制台中管理。")
  const rawPath = "/" + (key || "")
  const url = new URL("https://" + config.host + rawPath.split("/").map(encoded).join("/"))
  url.search = Object.entries(params).map(([k,v]) => encoded(k) + "=" + encoded(v)).join("&")
  return url
}

async function cosSignature(config, method, key, params, signedHeaders, keyTime) {
  const headerList = cosCanonical({ ...signedHeaders, host: config.host })
  const parameters = cosCanonical(params)
  const requestString = [method.toLowerCase(), "/" + (key || ""), parameters.fields, headerList.fields, ""].join("\n")
  const signKey = hex(await hmac(encoder.encode(config.secret), keyTime, "SHA-1"))
  const digest = hex(await crypto.subtle.digest("SHA-1", encoder.encode(requestString)))
  const signature = hex(await hmac(encoder.encode(signKey), ["sha1", keyTime, digest, ""].join("\n"), "SHA-1"))
  return {
    "q-sign-algorithm": "sha1", "q-ak": config.id, "q-sign-time": keyTime, "q-key-time": keyTime,
    "q-header-list": headerList.names, "q-url-param-list": parameters.names, "q-signature": signature
  }
}

export async function cosRequest(config, method, key, params = {}, options = {}) {
  const url = cosURL(config, key, params)
  const headers = new Headers(options.headers)
  if (config.token) headers.set("x-cos-security-token", config.token)
  const signedHeaders = Object.fromEntries(headers)
  delete signedHeaders["content-length"]
  const now = Math.floor(Date.now() / 1000)
  const auth = await cosSignature(config, method, key, params, signedHeaders, (now - 60) + ";" + (now + 900))
  headers.set("Authorization", Object.entries(auth).map(([k,v]) => k + "=" + v).join("&"))
  return fetchObjectStore(url, method, key, headers, options, config)
}

export async function assertCosTargetFree(cos, key) {
  // COS ignores forbid-overwrite when bucket versioning is active. Catch existing
  // targets in that mode too. A simultaneous write can still create two versions.
  try {
    await cosRequest(cos, "HEAD", key, {}, {operation:["检查目标路径", "目标路径 cos:HeadObject"]})
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return
    throw err
  }
  throw conflict()
}

// S3's ListObjectsV2 schema contains flat, text-only fields. Request percent-encoded
// keys so object names never appear as XML markup or invalid XML characters.
export function xmlField(xml, name) {
  const value = xml.match(new RegExp("<" + name + ">([\\s\\S]*?)</" + name + ">"))?.[1]
  if (value === undefined) return null
  return value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);/g, (_, entity) => {
    if (entity[0] === "#") return String.fromCodePoint(entity[1] === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)))
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[entity]
  })
}

async function remoteList(config, cursor, isCos) {
  const params = { "max-keys": String(PAGE_SIZE), "encoding-type": "url" }
  if (!isCos) params["list-type"] = "2"
  if (cursor) params[isCos ? "marker" : "continuation-token"] = cursor
  const response = await (isCos ? cosRequest : s3Request)(config, "GET", null, params)
  const xml = await response.text()
  if (!/<ListBucketResult[\s>]/.test(xml) || !xml.includes("</ListBucketResult>")) throw new ApiError(502, "存储服务返回的文件列表格式无效。")
  const urlEncoded = xmlField(xml, "EncodingType") === "url"
  const files = [...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([, entry]) => {
    const rawKey = xmlField(entry, "Key")
    const size = xmlField(entry, "Size")
    const modified = xmlField(entry, "LastModified")
    if (rawKey === null || size === null || !modified) throw new ApiError(502, "存储服务返回的对象信息不完整。")
    const file = fileInfo(urlEncoded ? decodeURIComponent(rawKey) : rawKey, size, modified)
    const etag = isCos && xmlField(entry, "ETag")
    if (etag) file.etag = etag
    return file
  })
  const truncated = xmlField(xml, "IsTruncated") === "true"
  const next = truncated ? xmlField(xml, isCos ? "NextMarker" : "NextContinuationToken") : null
  if (truncated && !next) throw new ApiError(502, "存储服务未返回下一页的位置，请刷新列表。")
  // Without a delimiter COS pages contain only objects. The last key is exactly
  // the exclusive marker we need, even across providers' marker-encoding variants.
  const marker = isCos && truncated && files.length ? files.at(-1).key : next
  return { files, truncated, cursor: marker }
}

function validateUploadKey(key) {
  if (/[\u0000-\u001f\u007f]/.test(key) || key.split("/").some(s => s === "." || s === "..")) {
    throw new ApiError(400, "上传路径不能包含控制字符或独立的点目录。")
  }
}

function requestType(request) {
  const supplied = request.headers.get("Content-Type") || ""
  return /^[\w.+-]+\/[\w.+-]+$/.test(supplied) ? supplied : "application/octet-stream"
}

// Read no more than the control message budget, including chunked requests.
export async function jsonBody(request, maxBytes) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new ApiError(415, "请使用 JSON 提交请求。")
  }
  if (Number(request.headers.get("content-length")) > maxBytes) throw new ApiError(413, "请求数据过大。")
  const reader = request.body?.getReader()
  if (!reader) throw new ApiError(400, "缺少请求参数。")
  const decoder = new TextDecoder('utf-8',{fatal:true})
  let input = "", size = 0
  for (;;) {
    const {done, value} = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw new ApiError(413, "请求数据过大。")
    }
    try { input += decoder.decode(value, {stream:true}) }
    catch { void reader.cancel().catch(()=>{}); throw new ApiError(400, "请求必须使用 UTF-8。") }
  }
  try { return parseRequestJSON(input + decoder.decode()) } catch { throw new ApiError(400, "请求必须包含有效的 JSON。") }
}

function validatePart(id, number) {
  if (typeof id !== "string" || !id || id.length > 1024 || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new ApiError(400, "上传任务 ID 无效。")
  }
  if (!Number.isInteger(number) || number < 1 || number > COS_PART_COUNT) {
    throw new ApiError(400, "分块编号超出允许范围。")
  }
}

async function signDirect(request, cos) {
  if (request.method !== "POST") throw new ApiError(405, "请使用 POST 申请传输链接。")
  if (!cos) throw new ApiError(400, "当前连接不支持腾讯云 COS 直传。")
  const body = await jsonBody(request, 16 * 1024)
  const { operation, key, size, uploadId, partNumber, contentType } = body || {}
  if (!["preview","download","upload","part"].includes(operation)) throw new ApiError(400, "传输操作无效。")
  if (typeof key !== "string" || !key || encoder.encode(key).length > 1024 || /[\uD800-\uDFFF]/u.test(key)) {
    throw new ApiError(400, "对象路径须为 1 至 1024 个 UTF-8 字节。")
  }
  validateUploadKey(key)
  const write = operation === "upload" || operation === "part"
  const method = write ? "PUT" : "GET"
  const headers = {}, params = {}
  if (write) {
    const part = operation === "part"
    if (!Number.isSafeInteger(size) || size < (part ? 1 : 0) || size > (part ? COS_PART_SIZE : UPLOAD_LIMIT)) {
      throw new ApiError(413, part ? "分块大小须在 1 字节至 16 MiB 之间。" : "整文件上传最大支持 95 MiB。")
    }
    if (part) {
      validatePart(uploadId, partNumber)
      Object.assign(params, { uploadId, partNumber: String(partNumber) })
      headers["content-type"] = "application/octet-stream"
    } else {
      if (typeof contentType !== "string" || contentType.length > 255 || /[\u0000-\u001f\u007f]/.test(contentType)) {
        throw new ApiError(400, "文件类型无效。")
      }
      await assertCosTargetFree(cos, key)
      headers["content-type"] = /^[\w.+-]+\/[\w.+-]+$/.test(contentType) ? contentType : "application/octet-stream"
      headers["x-cos-forbid-overwrite"] = "true"
    }
  } else {
    const ext = key.split(".").at(-1).toLowerCase()
    if (operation === "preview" && !/^(?:png|jpe?g|gif|webp|avif)$/.test(ext)) throw new ApiError(400, "此文件类型不支持图片预览。")
    params["response-content-type"] = operation === "preview" ? mimeByExtension[ext] : "application/octet-stream"
    params["response-content-disposition"] = attachmentName(key)
  }
  const now = Math.floor(Date.now() / 1000)
  const expiry = now + 600
  // File/Blob requests set Content-Length in the browser's HTTP stack. Binding it
  // to the signature limits each write to exactly the size accepted by this route.
  const signed = write ? {...headers, "content-length": String(size)} : headers
  const auth = await cosSignature(cos, method, key, params, signed, now + ";" + expiry)
  const query = { ...params, ...auth }
  if (cos.token) query["x-cos-security-token"] = cos.token
  return json({url:cosURL(cos, key, query).href, method, headers, expiresAt:new Date(expiry*1000).toISOString()})
}

async function multipart(request, cos, key, url) {
  if (!cos) throw new ApiError(400, "此存储连接支持整文件上传。超过 95 MiB 的素材需接入腾讯云 COS。")
  validateUploadKey(key)
  if (request.method === "PUT") throw new ApiError(405, "请刷新工作台，直接向腾讯云 COS 上传分块。")
  const uploadId = url.searchParams.get("uploadId")
  const protect = { "x-cos-forbid-overwrite": "true" }
  if (!uploadId) {
    if (request.method !== "POST") throw new ApiError(400, "缺少 COS 分块上传任务 ID。")
    await assertCosTargetFree(cos, key)
    const result = await cosRequest(cos, "POST", key, { uploads: "" }, { headers: { ...protect, "Content-Type": requestType(request) } })
    const id = xmlField(await result.text(), "UploadId")
    if (!id) throw new ApiError(502, "腾讯云未返回分块上传任务 ID，请重试。")
    return json({ uploadId: id }, 201)
  }
  if (uploadId.length > 1024) throw new ApiError(400, "上传任务 ID 无效。")
  if (request.method === "DELETE") {
    try {
      const result = await cosRequest(cos, "DELETE", key, { uploadId })
      await result.body?.cancel()
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 404)) throw err
    }
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
  }
  if (request.method !== "POST") throw new ApiError(405, "此接口支持 POST 和 DELETE 请求。")
  const manifest = await jsonBody(request, 256 * 1024)
  const parts = manifest?.parts
  if (!Array.isArray(parts) || !parts.length || parts.length > COS_PART_COUNT) throw new ApiError(400, "分块清单为空或文件超过 20 GiB。")
  const entries = parts.map((part, i) => {
    if (part?.number !== i + 1 || typeof part.etag !== "string" || !/^"?[\da-zA-Z-]{1,128}"?$/.test(part.etag)) {
      throw new ApiError(400, "分块编号或校验值无效，请重新上传该文件。")
    }
    return "<Part><PartNumber>" + part.number + "</PartNumber><ETag>" + part.etag + "</ETag></Part>"
  })
  await assertCosTargetFree(cos, key)
  const result = await cosRequest(cos, "POST", key, { uploadId }, {
    headers: { ...protect, "Content-Type": "application/xml", "x-cos-pnum-max": String(COS_PART_COUNT) },
    body: "<CompleteMultipartUpload>" + entries.join("") + "</CompleteMultipartUpload>"
  })
  if (!/<CompleteMultipartUploadResult[\s>]/.test(await result.text())) throw new ApiError(502, "腾讯云未确认分块合并成功，请刷新素材库核对上传结果。")
  return json({ ok: true, key }, 201)
}

function uploadInfo(request) {
  const length = request.headers.get("Content-Length")
  if (length === null || !/^\d+$/.test(length)) throw new ApiError(411, "上传请求缺少文件大小，请重新选择文件后上传。")
  if (Number(length) > UPLOAD_LIMIT) throw new ApiError(413, "单个文件最大支持 95 MiB。")
  if (Number(length) && !request.body) throw new ApiError(400, "未收到文件内容，请重新上传。")
  return { length, type: requestType(request) }
}

export async function storage(request, env) {
  try {
    const url = new URL(request.url)
    const cos = cosConfig(env)
    const s3 = cos ? null : s3Config(env)
    const remote = cos || s3
    const send = cos ? cosRequest : s3Request
    const bucket = env.BUCKET
    if (url.pathname === "/api/cos/sign") return await signDirect(request, cos)
    if (!remote && !bucket) throw new ApiError(503, "工作台尚未连接对象存储。")
    const backend = cos ? "cos" : s3 ? "s3" : "r2"
    if (url.pathname === "/api/files") {
      if (request.method !== "GET") throw new ApiError(405, "文件列表只支持 GET 请求。")
      const cursor = url.searchParams.get("cursor")
      const page = remote ? await remoteList(remote, cursor, Boolean(cos)) : await r2List(bucket, cursor)
      return json({ backend, ...page, ...(cos ? {cosOrigin: "https://" + cos.host} : {}) })
    }
    if (url.pathname !== "/api/object" && url.pathname !== "/api/multipart") throw new ApiError(404, "接口不存在。")
    const key = url.searchParams.get("key")
    if (!key || encoder.encode(key).length > 1024) throw new ApiError(400, "对象路径须为 1 至 1024 个 UTF-8 字节。")
    if (url.pathname === "/api/multipart") return await multipart(request, cos, key, url)
    if (cos && (request.method === "PUT" || request.method === "GET")) {
      throw new ApiError(405, "请刷新工作台，使用腾讯云 COS 直传链接。")
    }
    if (request.method === "PUT") {
      validateUploadKey(key)
      const { length, type } = uploadInfo(request)
      if (s3) {
        const result = await s3Request(s3, "PUT", key, {}, {
          headers: { "Content-Type": type, "Content-Length": length, "If-None-Match": "*" }, body: request.body
        })
        await result.body?.cancel()
      } else {
        const saved = await bucket.put(key, request.body, {
          onlyIf: new Headers({ "If-None-Match": "*" }), httpMetadata: { contentType: type }
        })
        if (!saved) throw conflict()
      }
      return json({ file: fileInfo(key, length, new Date(), type) }, 201)
    }
    if (request.method === "GET") {
      if (s3) {
        const result = await s3Request(s3, "GET", key)
        return download(key, result.body, result.headers.get("Content-Length"))
      }
      const object = await bucket.get(key)
      if (!object) throw new ApiError(404, "文件不存在，请刷新文件列表。")
      return download(key, object.body, object.size)
    }
    if (request.method === "DELETE") {
      if (remote) {
        const result = await send(remote, "DELETE", key)
        await result.body?.cancel()
      } else await bucket.delete(key)
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } })
    }
    throw new ApiError(405, "此接口支持 GET、PUT 和 DELETE 请求。")
  } catch (err) {
    if (err instanceof ApiError) return json({ error: err.message }, err.status)
    return json({ error: "存储请求未完成，请检查连接后重试。" }, 502)
  }
}
