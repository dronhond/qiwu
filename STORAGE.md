# 对象存储

浏览器直接向 COS 上传文件、读取预览和下载。工作台服务端校验访问身份和目标桶，签发仅适用于本次对象和操作的 HTTPS 地址。每个地址最长有效 10 分钟，SecretKey 保存在服务端。文件列表、删除、分块初始化、合并和取消使用同源的 `/api` 接口。

## 连接腾讯云 COS

组织管理员在「存储设置」填写本组织的完整桶名和地域。展开「获取密钥与更新 CAM 授权策略」即可复制按所填桶和地域生成的 CAM 策略，其中 `uid/` 后面是桶名末尾的主账号 APPID。已绑定的桶可在腾讯云给现有服务子用户补充相应权限，继续使用原连接。

新组织的 COS、GitHub、Gitee 与腾讯文档连接均从空配置开始，由该组织单独绑定。每个组织的配置使用独立记录，组织身份和记录路径参与加密校验。若两个组织主动授权同一个物理桶，两者访问范围取决于各自在腾讯云获得的权限；需要隔离文件内容时，分别绑定各自的专用桶。

文件 API 返回的 `X-Qiwu-Storage-Target` 同时绑定当前组织和存储位置。后续分页、上传、预览、下载和删除需沿用该标记并携带当前组织头 `X-Qiwu-Organization`。切换组织或桶后重新获取列表。已签发的 COS 链接在有效期内按签发时的操作和对象使用。

## 从单组织版本升级

由旧版数据迁移产生的组织可以继续使用原有连接。该组织保存的 COS 配置优先于以下原部署环境变量。仅对迁移组织保留原有 S3 或托管桶绑定。新建组织在本组织的设置页配置云服务。

| 服务端字段 | 如何填写 |
| --- | --- |
| `COS_BUCKET` | 在腾讯云 COS 控制台的存储桶列表复制完整桶名，含 APPID 后缀，例如 `studio-art-1250000000` |
| `COS_REGION` | 在桶概览中复制地域代码，例如广州为 `ap-guangzhou` |
| `COS_SECRET_ID` | 获准访问该桶的 CAM 子用户或临时凭据的 SecretId，存入服务端密钥设置 |
| `COS_SECRET_KEY` | 对应的 SecretKey，存入服务端密钥设置 |
| `COS_SESSION_TOKEN` | 使用 STS 临时凭据时填写安全令牌，并在过期前同步更新三项凭据 |

服务端通过 HTTPS 向该桶的腾讯云域名发起已签名请求。为工作台使用的 CAM 身份授予桶上的 `cos:GetBucket`，以及目标对象上的 `cos:HeadObject`、`cos:GetObject`、`cos:PutObject`、`cos:DeleteObject`。大文件上传另需 `cos:InitiateMultipartUpload`、`cos:UploadPart`、`cos:CompleteMultipartUpload` 与 `cos:AbortMultipartUpload`。使用自管 KMS 密钥时按该密钥策略配置相应访问权限。详见[请求签名](https://cloud.tencent.com/document/product/436/7778)和[列举对象](https://cloud.tencent.com/document/product/436/7734)。

上传前会检查目标路径。整文件写入、分块初始化和合并均携带腾讯云的禁止覆盖请求头。首次启用版本控制之前，该请求头可阻止并发上传覆盖同一路径。桶已开启版本控制时，COS 会忽略此头，同时创建同名对象可能产生多个版本。已有对象仍可通过桶的版本记录找回。详见[单次上传](https://cloud.tencent.com/document/product/436/7749)和[完成分块上传](https://cloud.tencent.com/document/product/436/7742)。

## 为浏览器直传配置跨域规则

在栖物「存储设置」展开「设置浏览器直传的跨域规则（CORS）」，点击「复制来源」。在腾讯云选择对应的存储桶，进入「安全管理 → 跨域访问 CORS 设置」，添加以下规则。[COS 存储桶列表](https://console.cloud.tencent.com/cos5/bucket) · [腾讯云跨域配置说明](https://cloud.tencent.com/document/product/436/13318)

| COS 控制台字段 | 填写内容 |
| --- | --- |
| 来源 Origin | 粘贴从栖物复制的来源，含协议、域名和非默认端口。例如 `https://art.example.com`。团队有多个访问域名时每行填写一个来源。 |
| 操作 Methods | 勾选 `GET` 和 `PUT`。 |
| Allowed-Headers | 填写 `*`，覆盖整文件和分块请求使用的请求头。 |
| Expose-Headers | 填写 `ETag`，栖物读取每块的 ETag 以完成合并。 |
| 超时 Max-Age | 建议 `600` 秒，供浏览器缓存跨域预检结果。 |

「测试连接」验证服务端可列出桶中的文件。保存上述规则后，在实际栖物域名上传一张图片并点击「预览图片」，验证浏览器的写入与读取。若分块上传提示无法读取 ETag，检查 Expose-Headers。迁移到新域名后为新来源添加同样的规则。CORS 用于浏览器跨域访问，文件操作仍需签名并受 CAM 权限限制。

## 迁移组织的 S3 兼容连接

从单组织版本迁移时，原存储桶可继续通过兼容 Amazon S3 的 HTTPS 接口接入。请在运行控制台的**服务端环境变量或托管密钥设置**中填写以下字段，然后按托管平台要求重新部署或重启服务。

| 字段 | 填写内容 |
| --- | --- |
| `S3_ENDPOINT` | 存储服务的区域 Endpoint，例如 `https://s3.ap-southeast-1.amazonaws.com` |
| `S3_REGION` | 存储桶的签名区域。Cloudflare R2 的 S3 接口填 `auto` |
| `S3_BUCKET` | 已有桶名称 |
| `S3_ACCESS_KEY_ID` | 服务端访问凭据的密钥 ID |
| `S3_SECRET_ACCESS_KEY` | 与 ID 配对的密钥，存入服务端密钥设置 |
| `S3_SESSION_TOKEN` | 使用临时安全凭据时填写，凭据过期时一并更新 |
| `S3_VIRTUAL_HOSTED` | 默认以 `endpoint/bucket/key` 访问。需要 `bucket.endpoint/key` 时填 `true`，Endpoint 中只填写服务主机 |

配置任一必填 S3 字段后，工作台使用该 S3 存储桶。配置缺项时，页面显示连接错误。切换存储后，列表显示新桶中的实际文件，原桶中的内容仍保存在原位置。

服务端身份需要指定桶上的 `s3:ListBucket`，以及桶内目标对象上的 `s3:GetObject`、`s3:PutObject`、`s3:DeleteObject` 权限。对象如使用自管加密密钥，还需供应商要求的密钥访问权限。端点需要支持 SigV4、ListObjectsV2、HTTPS 下的 UNSIGNED-PAYLOAD 和带 `If-None-Match: *` 的条件写入。可以先在测试目录上传一个小文件，再次上传同名文件，确认供应商返回冲突、原内容得以保留。

## 文件规则

- 单次 PUT 请求的上限是 95 MiB（99,614,720 字节）。腾讯云 COS 支持最多 20 GiB 的分块上传，每块最多 16 MiB，共 1,280 块。所有块提交成功后文件才会出现在桶中。上传过程中关闭浏览器可能留下尚未合并的分块，可通过腾讯云的碎片清理功能管理。详见[初始化上传](https://cloud.tencent.com/document/product/436/7746)和[取消上传](https://cloud.tencent.com/document/product/436/7740)。
- 完整对象路径最长 1,024 个 UTF-8 字节。上传支持中文、空格、特殊符号和多级目录。检测到同名对象时返回 409，换名或更换目录即可重试。
- 列表按每页最多 500 个对象读取，包含已有对象和零字节文件。S3 返回文件名与路径时保留大小写。路径中包含独立的 `.` 或 `..` 段的特殊 S3 对象请通过供应商控制台管理。
- COS 下载通过临时签名地址交付附件；其他存储后端通过同源接口返回内容。删除请求只操作所选完整路径。开启版本控制的存储桶按供应商版本策略处理删除。

### 同桶重命名与移动

在文件库点开文件，在「文件详情」选择「重命名」或「移动到」。可以选择根目录、已有目录，或输入新目录路径。栖物会显示完整目标路径。COS 在桶内复制数据。栖物校验目标副本后，可选择「确认清理原位置」或「保留两份并结束」。在同一浏览器重新打开文件库，可在「待完成的文件操作」继续。

同桶改名和移动支持未启用版本控制的桶及版本控制为 Enabled 的桶，单文件上限为 20 GiB。特殊 ACL、归档文件和无法校验的属性会阻止操作。请在改名或移动期间暂停其他工具对原路径和目标路径的写入。COS 在已开启版本控制的桶中忽略禁止覆盖请求头，删除接口也未提供按当前版本条件执行的选项。[复制对象](https://cloud.tencent.com/document/product/436/10881) · [分块复制](https://cloud.tencent.com/document/product/436/8287) · [删除对象](https://cloud.tencent.com/document/product/436/7743)

版本控制为 Enabled 时，应用固定源版本并复制到新名称。目标副本核验后，可选「确认隐藏原名称」，旧名称会得到删除标记，旧版文件仍保存在原名称下。选择「保留两份并结束」可保留两个名称。栖物需要桶级只读权限 `cos:GetBucketObjectVersions` 来核对版本顺序。若其他工具同时写入，新写入或删除标记可能暂时改变可见版本，请按冲突提示在 COS 历史记录中核对这两个路径。版本控制已暂停的桶会覆盖空版本，当前工作台会阻止此类桶的改名操作。[列举对象版本](https://cloud.tencent.com/document/product/436/35521) · [版本控制](https://cloud.tencent.com/document/product/436/19883)

如果「测试连接」通过、重命名时却提示拒绝访问，请在「存储设置」复制当前桶的策略，并在腾讯云 CAM 检查它是否已关联到栖物实际使用的子用户。使用长期密钥的连接可在 CAM 更新授权后直接重试。使用 STS 时，还需核对签发时的会话策略。若该策略限制了操作或资源，请修正签发策略，重新签发临时凭据，在栖物中一起更新 SecretId、SecretKey 和 SessionToken。[腾讯云 COS 权限排查](https://cloud.tencent.com/document/product/436/56637)

连接测试只列举文件。改名准备阶段需要查询桶的版本控制状态（`cos:GetBucketVersioning`），检查新旧路径（`cos:HeadObject`），并读取原文件的 ACL 和标签（`cos:GetObjectACL`、`cos:GetObjectTagging`）。简单复制需要读取原路径（`cos:GetObject`）和写入新路径（`cos:PutObject`）。使用目录级授权时，请检查权限是否覆盖这两个路径。复制后栖物还会读取新文件的元数据、ACL 和标签进行核验。原路径需要 `cos:DeleteObject` 才能完成清理。[CAM 操作与资源范围](https://cloud.tencent.com/document/product/598/69901) · [COS API 授权策略](https://cloud.tencent.com/document/product/436/31923)

## 接口

| 请求 | 返回 |
| --- | --- |
| `GET /api/files` | `{backend, files, truncated, cursor}`，每个文件含 `key, name, size, type, modified`。truncated 为 true 时，将 cursor URL 编码并传入下一次 `GET /api/files?cursor=…` |
| `POST /api/cos/sign` | 仅 COS。以 JSON 指定 `operation` 与 `key`。整文件 `upload` 提供 `size` 和 `contentType`，分块 `part` 提供 `size`、`uploadId`、`partNumber`，读取使用 `preview` 或 `download`。返回 `{url,method,headers,expiresAt}`。 |
| `POST /api/cos/move` | 同桶文件操作。指定当前组织和存储目标。通过 `prepare` 提交原路径、目标路径及列表中的文件标识，持返回凭据逐步 `step` 复制。用户确认后调用 `cleanup` 清理原位置，或通过 `abort` 取消未完成的复制。 |
| `PUT /api/object?key=…` | 用于其他后端。发送文件内容和 Content-Type，成功返回 201 和 `{file}`。 |
| `GET /api/object?key=…` | 用于其他后端。200 附件流，文件缺失返回 404。 |
| `DELETE /api/object?key=…` | 成功返回 204 |
| `POST /api/multipart?key=…` | 在 COS 初始化分块上传，返回 201 和 `{uploadId}`。可设置原文件 Content-Type |
| `POST /api/multipart?key=…&uploadId=…` | 提交 JSON `{"parts":[{"number":1,"etag":"…"}]}`，parts 按连续的块号升序排列。成功返回 201 和 `{ok:true,key}` |
| `DELETE /api/multipart?key=…&uploadId=…` | 取消未完成的任务，成功返回 204 |

签名请求携带文件列表返回的 `X-Qiwu-Storage-Target`。取得签名后，浏览器按返回的 `method` 和 `headers` 向 `url` 直接传输。每次分块上传成功后读取 COS 响应中的 `ETag` 并提交合并；块号从 1 开始，最多 1,280。旧客户端通过栖物代理向 COS 传输文件内容时会收到 405，此时需刷新页面。

构造文件请求请使用 `URLSearchParams` 编码完整 key。工作台接口的错误响应使用 `{error}`。托管入口负责校验站点访问身份与写入来源，存储模块仅供通过访问检查的请求调用。

条件写入与列表协议详见 [Amazon S3 PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)、[ListObjectsV2](https://docs.aws.amazon.com/AmazonS3/latest/API/API_ListObjectsV2.html) 和 [Cloudflare R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)。
