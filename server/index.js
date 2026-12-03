import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { pipeline } from 'node:stream';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import 'dotenv/config';
import compression from 'compression';
import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { createMemberAccountStore } from './member-account-store.js';
import { checkMemberAccountChange, checkMemberDeletion, isEffectiveAdmin } from './member-admin-policy.js';
import { applyHomeSelectionPolicy } from './album-permissions.js';
import { CONTRIBUTION_ENTITY_NAMES, normalizeContentContribution } from './content-contribution.js';
import { ASSET_MAX_BYTES, createDocsStore, isInlineAsset, seedContentDirectory } from './docs-store.js';
import { createAbstractStore, abstractOpen, ABSTRACT_COHORT } from './recruit-abstracts.js';
import { createApplicantStore, normalizeApplicantProfile, validatePassword } from './applicant-store.js';
import { createChunkedUploads, MAX_CHUNK_BYTES } from './chunked-uploads.js';
import { ATTACHMENT_MAX_FILE_BYTES, createSubmissionStore, MARKUP_EXTENSIONS, normalizeSubmissionFields, SUBMISSION_MAX_FILE_BYTES } from './recruit-submissions.js';
import { executeMemberImport, planMemberImport } from './member-import.js';
import { isPublicMember } from './member-visibility.js';
import { isPublicAlbumCategory, serializePublicAlbum } from './public-albums.js';
import { createAdminCredentials, loadSessionKey } from './site-secrets.js';
import { createStore } from './store.js';

const rootDirectory = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDirectory = path.resolve(rootDirectory, process.env.DATA_DIR || 'data');
const uploadsDirectory = path.join(dataDirectory, 'uploads');
const originalUploadsDirectory = path.join(uploadsDirectory, 'originals');
const imageVariantsDirectory = path.join(uploadsDirectory, 'variants');
const distDirectory = path.join(rootDirectory, 'dist');
const recruitSeedDirectory = path.join(rootDirectory, 'content', 'recruit');
const recruitContentDirectory = path.join(dataDirectory, 'recruit-content');
const isDevelopment = process.argv.includes('--dev');
const isProduction = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT || 3000);
const adminAccount = process.env.ADMIN_ACCOUNT || 'AILAB';
const adminPassword = process.env.ADMIN_PASSWORD || 'AILAB123';
const sessionSecret = process.env.SESSION_SECRET || 'change-this-session-secret-before-production';
const sessionCookie = 'ailab_session';
const applicantCookie = 'ailab_applicant';
const applicantSessionMs = 7 * 24 * 60 * 60 * 1000;
const cookieSecure = isProduction && process.env.COOKIE_SECURE !== 'false';
const execFileAsync = promisify(execFile);

if (isProduction) {
  const configurationErrors = [];
  if (!process.env.ADMIN_PASSWORD || adminPassword.length < 12 || adminPassword === 'AILAB123' || adminPassword.includes('replace-with')) configurationErrors.push('ADMIN_PASSWORD');
  if (!process.env.SESSION_SECRET || sessionSecret.length < 32 || sessionSecret.includes('replace-with') || sessionSecret === 'change-this-session-secret-before-production') configurationErrors.push('SESSION_SECRET');
  if (configurationErrors.length) {
    throw new Error(`Production configuration requires secure values for: ${configurationErrors.join(', ')}`);
  }
  if (!cookieSecure) console.warn('COOKIE_SECURE=false: administrator cookies will not require HTTPS.');
}

await Promise.all([
  mkdir(uploadsDirectory, { recursive: true }),
  mkdir(originalUploadsDirectory, { recursive: true }),
  mkdir(imageVariantsDirectory, { recursive: true }),
]);
// Session cookies are signed with SESSION_SECRET mixed with a key that only exists on this server (data/secrets),
// and the super administrator's password can be changed from the website (stored in data/secrets as well).
const sessionKey = await loadSessionKey(dataDirectory, sessionSecret);
const adminCredentials = createAdminCredentials(dataDirectory, { environmentPassword: adminPassword });
const store = createStore(dataDirectory);
const memberAccountStore = createMemberAccountStore(dataDirectory);
if (await seedContentDirectory(recruitSeedDirectory, recruitContentDirectory)) console.log('Recruitment content seeded from content/recruit');
const docsStore = createDocsStore(recruitContentDirectory);
const applicantStore = createApplicantStore(dataDirectory);
const submissionStore = createSubmissionStore(dataDirectory);
const abstractStore = createAbstractStore(dataDirectory);
const app = express();
const httpServer = createHttpServer(app);
// Node cuts off any request body after 5 minutes by default; a 130MB submission on a slow network needs longer.
httpServer.requestTimeout = 30 * 60 * 1000;
const loginAttempts = new Map();
const loginWindowMs = 15 * 60 * 1000;
const maxLoginAttempts = 10;
const submissionAttempts = new Map();
const submissionWindowMs = 60 * 60 * 1000;
const maxSubmissionsPerWindow = 10;
const allowedUploadExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif',
  '.mp4', '.webm', '.ogg', '.mov', '.m4v',
  '.pdf', '.txt', '.md', '.csv', '.json', '.zip', '.gz',
  '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx',
  '.py', '.ipynb', '.js', '.jsx', '.ts', '.tsx', '.css',
]);
const blockedUploadMimeTypes = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/xml', 'text/xml']);
const bilibiliMetadataCache = new Map();
const bilibiliCoverCache = new Map();
const bilibiliCacheTtlMs = 12 * 60 * 60 * 1000;
const bilibiliCoverMaxBytes = 10 * 1024 * 1024;
const resourceCoverCache = new Map();
const imageVariantWidths = [320, 640, 960, 1440, 1920];
const imageVariantJobs = new Map();
const imageVariantExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);

const normalizeVariantWidth = (value) => {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return 960;
  return imageVariantWidths.find((width) => requested <= width) || imageVariantWidths.at(-1);
};

const getImageVariantPaths = (filename, width) => {
  if (!filename || path.basename(filename) !== filename || !imageVariantExtensions.has(path.extname(filename).toLowerCase())) {
    return null;
  }
  const sourcePath = path.join(uploadsDirectory, filename);
  const digest = crypto.createHash('sha256').update(filename).digest('hex').slice(0, 20);
  return {
    sourcePath,
    variantPath: path.join(imageVariantsDirectory, `${digest}-w${width}-q84.webp`),
  };
};

const ensureImageVariant = async (filename, width) => {
  const paths = getImageVariantPaths(filename, width);
  if (!paths || !existsSync(paths.sourcePath)) {
    const error = new Error('图片不存在');
    error.status = 404;
    throw error;
  }
  if (existsSync(paths.variantPath)) return paths.variantPath;

  const jobKey = `${filename}:${width}`;
  if (imageVariantJobs.has(jobKey)) return imageVariantJobs.get(jobKey);

  const job = (async () => {
    const temporaryPath = `${paths.variantPath}.${crypto.randomUUID()}.tmp`;
    try {
      await sharp(paths.sourcePath)
        .rotate()
        .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 84, effort: 4, smartSubsample: true })
        .toFile(temporaryPath);
      await rename(temporaryPath, paths.variantPath);
      return paths.variantPath;
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      imageVariantJobs.delete(jobKey);
    }
  })();

  imageVariantJobs.set(jobKey, job);
  return job;
};

const getBilibiliId = (value = '') => {
  const input = String(value).trim();
  const match = input.match(/BV[0-9A-Za-z]{10}/i);
  if (!match) return '';
  try {
    const url = new URL(input);
    const hostname = url.hostname.toLowerCase();
    if (hostname !== 'bilibili.com' && !hostname.endsWith('.bilibili.com')) return '';
  } catch {
    if (input !== match[0]) return '';
  }
  return `BV${match[0].slice(2)}`;
};

const normalizeBilibiliImage = (value) => {
  if (!value) return '';
  const normalized = value.startsWith('//') ? `https:${value}` : value;
  try {
    const url = new URL(normalized);
    const hostname = url.hostname.toLowerCase();
    if (!['http:', 'https:'].includes(url.protocol) || (!hostname.endsWith('.hdslb.com') && !hostname.endsWith('.biliimg.com'))) return '';
    url.protocol = 'https:';
    return url.href;
  } catch {
    return '';
  }
};

const fetchBilibiliMetadata = async (value) => {
  const bvid = getBilibiliId(value);
  if (!bvid) {
    const error = new Error('无法识别该 B 站视频链接');
    error.status = 400;
    throw error;
  }

  const cached = bilibiliMetadataCache.get(bvid);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      signal: controller.signal,
      headers: { 'User-Agent': 'DHU-AILAB-Homepage/1.0' },
    });
    if (!response.ok) throw new Error(`Bilibili responded with ${response.status}`);
    const payload = await response.json();
    const thumbnailUrl = normalizeBilibiliImage(payload?.data?.pic);
    if (payload?.code !== 0 || !thumbnailUrl) throw new Error('Bilibili metadata is unavailable');

    const metadataValue = {
      bvid,
      title: String(payload.data.title || ''),
      description: String(payload.data.desc || ''),
      thumbnail_url: thumbnailUrl,
    };
    if (bilibiliMetadataCache.size >= 200) bilibiliMetadataCache.delete(bilibiliMetadataCache.keys().next().value);
    bilibiliMetadataCache.set(bvid, { value: metadataValue, expiresAt: Date.now() + bilibiliCacheTtlMs });
    return metadataValue;
  } catch (cause) {
    const error = new Error(cause?.name === 'AbortError' ? '获取 B 站封面超时' : '暂时无法获取 B 站视频封面');
    error.status = 502;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};

const fetchBilibiliCover = async (value) => {
  const imageUrl = normalizeBilibiliImage(value);
  if (!imageUrl) {
    const error = new Error('无法识别该 B 站封面地址');
    error.status = 400;
    throw error;
  }

  const cached = bilibiliCoverCache.get(imageUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(imageUrl, {
      signal: controller.signal,
      headers: {
        Referer: 'https://www.bilibili.com/',
        'User-Agent': 'DHU-AILAB-Homepage/1.0',
      },
    });
    const contentType = response.headers.get('content-type') || '';
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (!response.ok || !contentType.startsWith('image/') || contentLength > bilibiliCoverMaxBytes) {
      throw new Error('Bilibili cover is unavailable');
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > bilibiliCoverMaxBytes) throw new Error('Bilibili cover is too large');
    const valueToCache = { buffer, contentType };
    if (bilibiliCoverCache.size >= 100) bilibiliCoverCache.delete(bilibiliCoverCache.keys().next().value);
    bilibiliCoverCache.set(imageUrl, { value: valueToCache, expiresAt: Date.now() + bilibiliCacheTtlMs });
    return valueToCache;
  } catch (cause) {
    const error = new Error(cause?.name === 'AbortError' ? '获取 B 站封面超时' : '暂时无法加载 B 站视频封面');
    error.status = 502;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
};

const shouldRefreshBilibiliThumbnail = (thumbnailUrl = '') => {
  if (!thumbnailUrl) return true;
  try {
    const hostname = new URL(thumbnailUrl).hostname.toLowerCase();
    return hostname.endsWith('.hdslb.com') || hostname.endsWith('.biliimg.com');
  } catch {
    return false;
  }
};

const getYouTubeId = (value = '') => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') return url.pathname.split('/').filter(Boolean)[0] || '';
    if (host !== 'youtube.com' && host !== 'm.youtube.com') return '';
    if (url.pathname === '/watch') return url.searchParams.get('v') || '';
    return url.pathname.match(/^\/(?:shorts|embed)\/([^/]+)/)?.[1] || '';
  } catch { return ''; }
};

const getGitHubRepository = (value = '') => {
  try {
    const url = new URL(value);
    if (url.hostname.toLowerCase() !== 'github.com') return null;
    const [owner, repository] = url.pathname.split('/').filter(Boolean);
    if (!owner || !repository) return null;
    return { owner, repository: repository.replace(/\.git$/i, '') };
  } catch { return null; }
};

const getAutomaticResourceThumbnail = (value = '') => {
  const youtubeId = getYouTubeId(value);
  if (youtubeId && /^[\w-]{6,20}$/.test(youtubeId)) return `https://i.ytimg.com/vi/${youtubeId}/hqdefault.jpg`;
  const github = getGitHubRepository(value);
  if (github) return `https://opengraph.githubassets.com/1/${encodeURIComponent(github.owner)}/${encodeURIComponent(github.repository)}`;
  return '';
};

const normalizeResourceCoverUrl = (value = '') => {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const allowed = host === 'opengraph.githubassets.com' || host === 'i.ytimg.com' || host === 'img.youtube.com' || host.endsWith('.hdslb.com') || host.endsWith('.biliimg.com');
    if (!allowed || !['http:', 'https:'].includes(url.protocol)) return '';
    url.protocol = 'https:';
    return url.href;
  } catch { return ''; }
};

const fetchResourceCover = async (value) => {
  const imageUrl = normalizeResourceCoverUrl(value);
  if (!imageUrl) {
    const error = new Error('不支持该封面地址');
    error.status = 400;
    throw error;
  }
  const cached = resourceCoverCache.get(imageUrl);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const imageHost = new URL(imageUrl).hostname.toLowerCase();
  const fetchUrl = imageHost === 'i.ytimg.com' || imageHost === 'img.youtube.com'
    ? `https://wsrv.nl/?${new URLSearchParams({ url: imageUrl, output: 'webp' })}`
    : imageUrl;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch(fetchUrl, { signal: controller.signal, headers: { Referer: 'https://www.dhuailab.com/', 'User-Agent': 'DHU-AILAB-Homepage/1.0' } });
    const contentType = response.headers.get('content-type') || '';
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (!response.ok || !contentType.startsWith('image/') || contentLength > bilibiliCoverMaxBytes) throw new Error('Cover unavailable');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > bilibiliCoverMaxBytes) throw new Error('Cover too large');
    const cover = { buffer, contentType };
    if (resourceCoverCache.size >= 150) resourceCoverCache.delete(resourceCoverCache.keys().next().value);
    resourceCoverCache.set(imageUrl, { value: cover, expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 });
    return cover;
  } catch (cause) {
    const error = new Error(cause?.name === 'AbortError' ? '获取封面超时' : '暂时无法加载封面');
    error.status = 502;
    throw error;
  } finally { clearTimeout(timeout); }
};

const enrichEntityPayload = async (entityName, payload) => {
  if (entityName === 'VideoLink' && payload?.bilibili_url && shouldRefreshBilibiliThumbnail(payload.thumbnail_url)) {
    try {
      const metadata = await fetchBilibiliMetadata(payload.bilibili_url);
      return {
        ...payload,
        title: payload.title || metadata.title,
        description: payload.description || metadata.description,
        thumbnail_url: metadata.thumbnail_url,
      };
    } catch {
      return payload;
    }
  }

  if (entityName === 'StudyMaterial' && payload?.file_url && !payload.thumbnail_url) {
    if (getBilibiliId(payload.file_url)) {
      try {
        const metadata = await fetchBilibiliMetadata(payload.file_url);
        return { ...payload, thumbnail_url: metadata.thumbnail_url };
      } catch { return payload; }
    }
    const thumbnailUrl = getAutomaticResourceThumbnail(payload.file_url);
    if (thumbnailUrl) return { ...payload, thumbnail_url: thumbnailUrl };
  }

  if (entityName !== 'GuideCourse' || payload?.image_url) return payload;
  const courseUrls = [payload.primary_url, payload.secondary_url].filter(Boolean);
  const bilibiliUrl = courseUrls.find((value) => getBilibiliId(value));
  if (bilibiliUrl) {
    try {
      const metadata = await fetchBilibiliMetadata(bilibiliUrl);
      return {
        ...payload,
        title: payload.title || metadata.title,
        description: payload.description || metadata.description,
        image_url: metadata.thumbnail_url,
      };
    } catch { return payload; }
  }
  const thumbnailUrl = courseUrls.map(getAutomaticResourceThumbnail).find(Boolean);
  return thumbnailUrl ? { ...payload, image_url: thumbnailUrl } : payload;
};

app.disable('x-powered-by');
if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(compression({ threshold: 1024 }));
app.use(express.json({ limit: '1mb' }));
app.get('/media/image/:filename', async (req, res, next) => {
  try {
    const width = normalizeVariantWidth(req.query.w);
    const variantPath = await ensureImageVariant(req.params.filename, width);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Content-Type', 'image/webp');
    res.sendFile(path.basename(variantPath), { root: imageVariantsDirectory });
  } catch (error) {
    next(error);
  }
});
app.use('/uploads', express.static(uploadsDirectory, {
  fallthrough: false,
  immutable: true,
  maxAge: '30d',
}));
app.get('/docs-assets/:cohort/*assetPath', async (req, res, next) => {
  try {
    const relativePath = req.params.assetPath.join('/');
    // Files of an unpublished cohort are visible to administrators only (editor preview).
    const isAdminRequest = (await resolveSession(req))?.role === 'admin';
    const filePath = isAdminRequest ? docsStore.resolveAsset(req.params.cohort, relativePath) : await docsStore.resolvePublicAsset(req.params.cohort, relativePath);
    if (!filePath) return res.status(404).end();
    const onError = (error) => {
      if (error && !res.headersSent) res.status(404).end();
    };
    if (isAdminRequest) res.setHeader('Cache-Control', 'private, no-store');
    if (req.query.download === '1' || !isInlineAsset(filePath)) {
      return res.download(filePath, path.basename(filePath), { maxAge: isAdminRequest ? 0 : '1h' }, onError);
    }
    res.sendFile(filePath, { maxAge: isAdminRequest ? 0 : '1h' }, onError);
  } catch (error) {
    next(error);
  }
});
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const parseCookies = (header = '') => Object.fromEntries(
  header.split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const index = part.indexOf('=');
    return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  })
);

const createSession = (session, ttlMs = 12 * 60 * 60 * 1000) => {
  const payload = Buffer.from(JSON.stringify({ ...session, exp: Date.now() + ttlMs })).toString('base64url');
  const signature = crypto.createHmac('sha256', sessionKey).update(payload).digest('base64url');
  return `${payload}.${signature}`;
};

const verifySession = (token = '', roles = ['admin', 'member']) => {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return false;
  const expected = crypto.createHmac('sha256', sessionKey).update(payload).digest('base64url');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return false;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!roles.includes(session.role) || session.exp <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
};

const resolveSession = async (req) => {
  const token = parseCookies(req.headers.cookie)[sessionCookie];
  const session = verifySession(token);
  if (!session) return null;
  if (session.role === 'admin') return (session.v || 0) === await adminCredentials.version() ? { role: 'admin', super: true } : null;
  const account = await memberAccountStore.getByMemberId(session.member_id);
  if (!account || !account.active || account.session_version !== session.session_version) return null;
  const member = await store.get('Member', session.member_id);
  if (!member) return null;
  return { role: isEffectiveAdmin(account) ? 'admin' : 'member', super: false, account, member };
};

const requireAuth = async (req, res, next) => {
  req.auth = await resolveSession(req);
  if (!req.auth) return res.status(401).json({ message: '请先登录账号' });
  next();
};

const requireAdmin = async (req, res, next) => {
  req.auth = await resolveSession(req);
  if (req.auth?.role !== 'admin') return res.status(401).json({ message: '请先登录管理员账号' });
  next();
};

const requireMember = async (req, res, next) => {
  req.auth = await resolveSession(req);
  if (!req.auth?.member) return res.status(401).json({ message: '请先登录成员账号' });
  next();
};

// Applicants have their own cookie and their own role. resolveSession only accepts admin and member tokens,
// so an applicant session never satisfies requireAuth, requireMember or requireAdmin.
const applicantCookieOptions = { httpOnly: true, sameSite: 'lax', secure: cookieSecure, path: '/' };

const setApplicantCookie = (res, applicant) => {
  res.cookie(applicantCookie, createSession({ role: 'applicant', applicant_id: applicant.id, session_version: applicant.session_version }, applicantSessionMs), { ...applicantCookieOptions, maxAge: applicantSessionMs });
};

const resolveApplicant = async (req) => {
  const session = verifySession(parseCookies(req.headers.cookie)[applicantCookie], ['applicant']);
  if (!session) return null;
  const applicant = await applicantStore.getById(session.applicant_id);
  return applicant && applicant.session_version === session.session_version ? applicant : null;
};

const requireApplicant = async (req, res, next) => {
  try {
    req.applicant = await resolveApplicant(req);
    if (!req.applicant) return res.status(401).json({ message: '请先登录报名账号' });
    next();
  } catch (error) {
    next(error);
  }
};

const setSessionCookie = (res, session) => {
  res.cookie(sessionCookie, createSession(session), {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure,
    path: '/',
    maxAge: 12 * 60 * 60 * 1000,
  });
};

const memberUser = (member, account) => ({
  id: member.id,
  role: isEffectiveAdmin(account) ? 'admin' : 'member',
  is_member: true,
  is_super: false,
  full_name: member.name,
  headline: member.title || (isEffectiveAdmin(account) ? '管理员' : '实验室成员'),
  avatar_url: member.photo_url || '',
  account: account.account,
  must_change_password: account.must_change_password,
});

// password_customized is false while the super administrator still signs in with ADMIN_PASSWORD from the environment.
const superAdminUser = async () => ({ id: 'ailab-admin', role: 'admin', is_super: true, full_name: 'AILAB 管理员', headline: '管理员', password_customized: await adminCredentials.isCustomized() });

const registerLoginFailure = (clientKey, attempt, now) => {
  loginAttempts.set(clientKey, {
    count: (attempt?.count || 0) + 1,
    resetAt: attempt?.resetAt || now + loginWindowMs,
  });
};

app.get('/api/health', (_req, res) => res.json({ ok: true }));

app.post('/api/auth/login', async (req, res) => {
  const { account, password } = req.body || {};
  const now = Date.now();
  for (const [key, attempt] of loginAttempts) {
    if (attempt.resetAt <= now) loginAttempts.delete(key);
  }
  const normalizedAccount = String(account || '').trim();
  const clientKey = `${req.ip || req.socket.remoteAddress || 'unknown'}:${normalizedAccount.toLowerCase()}`;
  const attempt = loginAttempts.get(clientKey);
  if (attempt && attempt.count >= maxLoginAttempts) {
    res.setHeader('Retry-After', String(Math.ceil((attempt.resetAt - now) / 1000)));
    return res.status(429).json({ message: '登录尝试次数过多，请稍后再试' });
  }
  if (normalizedAccount === adminAccount && await adminCredentials.verify(password || '')) {
    loginAttempts.delete(clientKey);
    setSessionCookie(res, { role: 'admin', v: await adminCredentials.version() });
    return res.json(await superAdminUser());
  }

  const memberAccount = await memberAccountStore.authenticate(normalizedAccount, password || '');
  const member = memberAccount ? await store.get('Member', memberAccount.member_id) : null;
  if (!memberAccount || !member) {
    registerLoginFailure(clientKey, attempt, now);
    return res.status(401).json({ message: '账号或密码错误' });
  }

  loginAttempts.delete(clientKey);
  setSessionCookie(res, { role: 'member', member_id: member.id, session_version: memberAccount.session_version });
  res.json(memberUser(member, memberAccount));
});

app.get('/api/auth/me', requireAuth, async (req, res, next) => {
  try {
    if (req.auth.super) return res.json(await superAdminUser());
    res.json(memberUser(req.auth.member, req.auth.account));
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/change-password', requireMember, async (req, res, next) => {
  try {
    const { current_password: currentPassword, new_password: newPassword } = req.body || {};
    const account = await memberAccountStore.changePassword(req.auth.member.id, currentPassword || '', newPassword || '');
    setSessionCookie(res, { role: 'member', member_id: req.auth.member.id, session_version: account.session_version });
    res.json(memberUser(req.auth.member, account));
  } catch (error) {
    next(error);
  }
});

// The super administrator (ADMIN_ACCOUNT) changes its own password. Every other administrator session ends.
app.post('/api/auth/admin-password', requireAdmin, async (req, res, next) => {
  try {
    if (!req.auth.super) return res.status(403).json({ message: '只有超级管理员账号可以在这里修改密码' });
    const { current_password: currentPassword, new_password: newPassword } = req.body || {};
    const version = await adminCredentials.change(currentPassword || '', newPassword || '');
    setSessionCookie(res, { role: 'admin', v: version });
    res.json(await superAdminUser());
  } catch (error) {
    next(error);
  }
});

app.post('/api/auth/logout', (_req, res) => {
  res.clearCookie(sessionCookie, { httpOnly: true, sameSite: 'lax', secure: cookieSecure, path: '/' });
  res.clearCookie('ailab_admin_session', { httpOnly: true, sameSite: 'lax', secure: cookieSecure, path: '/' });
  res.status(204).end();
});

const splitMemberAccountPayload = (payload) => {
  const {
    account,
    account_active: accountActive,
    account_is_admin: accountIsAdmin,
    reset_member_password: resetMemberPassword,
    must_change_password: _mustChangePassword,
    account_last_login_at: _accountLastLoginAt,
    ...memberPayload
  } = payload;
  return {
    memberPayload,
    accountConfig: {
      account,
      active: accountActive,
      admin: typeof accountIsAdmin === 'boolean' ? accountIsAdmin : undefined,
      resetPassword: resetMemberPassword === true,
    },
  };
};

const withMemberAccount = (member, account) => ({
  ...member,
  account: account?.account || '',
  account_active: account?.active ?? true,
  account_is_admin: account?.is_admin === true,
  must_change_password: account?.must_change_password ?? false,
  account_last_login_at: account?.last_login_at || '',
  reset_member_password: false,
});

app.post('/api/admin/member-import', requireAdmin, async (req, res, next) => {
  try {
    const members = await store.list('Member', '', 5000);
    const accounts = await memberAccountStore.listSummaries();
    const plan = planMemberImport(req.body?.rows, members, accounts);
    if (req.body?.dry_run !== false) return res.json({ dry_run: true, ...plan });
    res.status(201).json({ dry_run: false, ...await executeMemberImport(plan, { store, memberAccountStore }) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/public/members', async (req, res, next) => {
  try {
    const records = await store.list('Member', req.query.sort, req.query.limit || 500);
    res.setHeader('Cache-Control', 'no-store');
    res.json(records.filter(isPublicMember));
  } catch (error) {
    next(error);
  }
});

// The footer and the home page only show how many members, awards and activities there are.
app.get('/api/public/stats', async (_req, res, next) => {
  try {
    const [members, awards, activities] = await Promise.all([
      store.list('Member', '', 500),
      store.list('Award', '', 500),
      store.list('Activity', '', 500),
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ members: members.filter(isPublicMember).length, awards: awards.length, activities: activities.length });
  } catch (error) {
    next(error);
  }
});

app.get('/api/public/home-photos', async (_req, res, next) => {
  try {
    const albums = await store.list('Album', '-date', 500);
    const featured = albums.flatMap((album) => (Array.isArray(album.images) ? album.images : [])
      .filter((image) => image.is_home_featured === true && image.url)
      .map((image) => ({
        id: `${album.id}:${image.id}`,
        url: image.url,
        alt: album.title || '实验室相册照片',
      })));
    if (featured.length > 0) {
      res.setHeader('Cache-Control', 'no-store');
      return res.json(featured);
    }
    const legacyImages = await store.list('HomeImage', 'order_index', 50);
    res.setHeader('Cache-Control', 'no-store');
    res.json(legacyImages
      .filter((image) => image.is_visible !== false && image.image_url)
      .map((image) => ({ id: image.id, url: image.image_url, alt: image.title || '实验室风采照片' })));
  } catch (error) {
    next(error);
  }
});

app.get('/api/public/albums', async (req, res, next) => {
  const category = String(req.query.category || '');
  if (!isPublicAlbumCategory(category)) return res.status(400).json({ message: '相册分类不正确' });
  try {
    const albums = await store.list('Album', '-date', 500);
    res.setHeader('Cache-Control', 'no-store');
    res.json(albums
      .filter((album) => album.category === category)
      .map(serializePublicAlbum)
      .filter(Boolean));
  } catch (error) {
    next(error);
  }
});

// Administrators can add ?preview=1 to see unpublished cohorts and draft pages as they will look once published.
const wantsPreview = async (req) => req.query.preview === '1' && (await resolveSession(req))?.role === 'admin';

app.get('/api/docs/cohorts', async (req, res, next) => {
  try {
    res.json(await docsStore.listCohorts({ preview: await wantsPreview(req) }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/docs/:cohort/pages', async (req, res, next) => {
  try {
    const preview = await wantsPreview(req);
    const cohort = await docsStore.getCohort(req.params.cohort, { preview });
    if (!cohort) return res.status(404).json({ message: '没有找到这一期招新' });
    res.json({ cohort, pages: await docsStore.listPages(cohort.id, { preview }) });
  } catch (error) {
    next(error);
  }
});

app.get('/api/docs/:cohort/pages/:slug', async (req, res, next) => {
  try {
    const preview = await wantsPreview(req);
    const cohort = await docsStore.getCohort(req.params.cohort, { preview });
    const page = cohort && await docsStore.getPage(cohort.id, req.params.slug, { preview });
    if (!page) return res.status(404).json({ message: '没有找到这篇文档' });
    res.json(page);
  } catch (error) {
    next(error);
  }
});

// Counts a request against a limit as soon as it starts (so parallel requests cannot slip past the check),
// and gives the slot back if the request does not end in success (201).
const holdSlot = (map, key, time, res) => {
  map.set(key, [...(map.get(key) || []), time]);
  let settled = false;
  const release = () => {
    if (settled) return;
    settled = true;
    if (res.statusCode === 201 && res.writableFinished) return;
    const list = map.get(key) || [];
    const index = list.indexOf(time);
    if (index >= 0) list.splice(index, 1);
    if (list.length) map.set(key, list);
    else map.delete(key);
  };
  res.on('finish', release);
  res.on('close', release);
};

// --- applicant accounts: register, sign in, sign out ---
const applicantRegistrations = new Map();
const applicantLoginFailures = new Map();
const registrationWindowMs = 60 * 60 * 1000;
// Campus and dorm networks put many students behind one public IP, so this is generous, and only successful registrations count.
const maxRegistrationsPerWindow = 200;

const limitRegistration = (req, res, next) => {
  const now = Date.now();
  for (const [key, timestamps] of applicantRegistrations) {
    const recent = timestamps.filter((time) => now - time < registrationWindowMs);
    if (recent.length) applicantRegistrations.set(key, recent);
    else applicantRegistrations.delete(key);
  }
  const clientKey = req.ip || req.socket.remoteAddress || 'unknown';
  const recent = applicantRegistrations.get(clientKey) || [];
  if (recent.length >= maxRegistrationsPerWindow) {
    res.setHeader('Retry-After', String(Math.ceil((recent[0] + registrationWindowMs - now) / 1000)));
    return res.status(429).json({ message: '注册过于频繁，请稍后再试' });
  }
  holdSlot(applicantRegistrations, clientKey, now, res);
  next();
};

const applicantUser = ({ id, student_id: studentId, name, grade, major }) => ({ id, student_id: studentId, name, grade, major });

app.post('/api/recruit/register', limitRegistration, async (req, res, next) => {
  try {
    const profile = normalizeApplicantProfile(req.body);
    const applicant = await applicantStore.register(profile, validatePassword(req.body?.password));
    setApplicantCookie(res, applicant);
    res.status(201).json(applicantUser(applicant));
  } catch (error) {
    next(error);
  }
});

app.post('/api/recruit/login', async (req, res, next) => {
  try {
    const now = Date.now();
    for (const [key, attempt] of applicantLoginFailures) {
      if (attempt.resetAt <= now) applicantLoginFailures.delete(key);
    }
    const studentId = String(req.body?.student_id ?? '').trim();
    const clientKey = `${req.ip || req.socket.remoteAddress || 'unknown'}:${studentId.toLowerCase()}`;
    const attempt = applicantLoginFailures.get(clientKey);
    if (attempt && attempt.count >= maxLoginAttempts) {
      res.setHeader('Retry-After', String(Math.ceil((attempt.resetAt - now) / 1000)));
      return res.status(429).json({ message: '登录尝试次数过多，请稍后再试' });
    }
    const applicant = await applicantStore.authenticate(studentId, req.body?.password);
    if (!applicant) {
      applicantLoginFailures.set(clientKey, { count: (attempt?.count || 0) + 1, resetAt: attempt?.resetAt || now + loginWindowMs });
      return res.status(401).json({ message: '学号或密码错误' });
    }
    applicantLoginFailures.delete(clientKey);
    setApplicantCookie(res, applicant);
    res.json(applicantUser(applicant));
  } catch (error) {
    next(error);
  }
});

app.post('/api/recruit/logout', (_req, res) => {
  res.clearCookie(applicantCookie, applicantCookieOptions);
  res.status(204).end();
});

app.get('/api/recruit/me', requireApplicant, (req, res) => res.json(applicantUser(req.applicant)));

// The signed-in applicant's own submissions in this cohort, and the paper they are held to once the choice is locked.
app.get('/api/recruit/:cohort/my-submissions', requireApplicant, async (req, res, next) => {
  try {
    const cohort = await docsStore.getCohort(req.params.cohort);
    if (!cohort) return res.status(404).json({ message: '没有找到这一期招新' });
    const submissions = await submissionStore.listOwn(cohort.id, req.applicant.id);
    const lockedDirection = cohort.submission.directionLock?.locked ? await submissionStore.lockedDirection(cohort.id, req.applicant.student_id) : '';
    res.json({ submissions, locked_direction: lockedDirection });
  } catch (error) {
    next(error);
  }
});

// Abstracts use the existing applicant session, but never change the report or paper choice.
app.get('/api/recruit/:cohort/my-abstracts', requireApplicant, async (req, res, next) => {
  try {
    const cohort = await docsStore.getCohort(req.params.cohort);
    if (!cohort || cohort.id !== ABSTRACT_COHORT) return res.status(404).json({ message: '没有找到摘要提交批次' });
    const direction = await submissionStore.lockedDirection(cohort.id, req.applicant.student_id);
    res.json({ records: await abstractStore.list(cohort.id, req.applicant.id), direction, open: abstractOpen(cohort) });
  } catch (error) { next(error); }
});
app.get('/api/recruit/:cohort/abstracts', requireAuth, async (req, res, next) => {
  try {
    const cohort = await docsStore.getCohort(req.params.cohort);
    if (!cohort || cohort.id !== ABSTRACT_COHORT) return res.status(404).json({ message: '没有找到摘要提交批次' });
    const records = await abstractStore.list(cohort.id);
    res.json(await Promise.all(records.map(async record => ({ ...record, direction: await submissionStore.lockedDirection(cohort.id, record.student_id) }))));
  } catch (error) { next(error); }
});

app.post('/api/recruit/password', requireApplicant, async (req, res, next) => {
  try {
    const applicant = await applicantStore.changePassword(req.applicant.id, req.body?.current_password, req.body?.new_password);
    setApplicantCookie(res, applicant);
    res.json(applicantUser(applicant));
  } catch (error) {
    next(error);
  }
});

const limitSubmissions = (req, res, next) => {
  const now = Date.now();
  for (const [key, timestamps] of submissionAttempts) {
    const recent = timestamps.filter((time) => now - time < submissionWindowMs);
    if (recent.length) submissionAttempts.set(key, recent);
    else submissionAttempts.delete(key);
  }
  const clientKey = req.applicant?.id || req.ip || req.socket.remoteAddress || 'unknown';
  const recent = submissionAttempts.get(clientKey) || [];
  if (recent.length >= maxSubmissionsPerWindow) {
    res.setHeader('Retry-After', String(Math.ceil((recent[0] + submissionWindowMs - now) / 1000)));
    return res.status(429).json({ message: '提交过于频繁，请稍后再试' });
  }
  // Only accepted submissions count: a student who gets a few lock or file-type errors near the deadline is not shut out.
  holdSlot(submissionAttempts, clientKey, now, res);
  next();
};

app.post('/api/recruit/:cohort/abstracts', requireApplicant, async (req, res, next) => {
  try {
    const cohort = await docsStore.getCohort(req.params.cohort);
    if (!abstractOpen(cohort)) return res.status(403).json({ message: '摘要提交已关闭' });
    res.status(201).json(await abstractStore.add(cohort, req.applicant, req.body?.abstract));
  } catch (error) { next(error); }
});

const requireOpenCohort = async (req, res, next) => {
  try {
    const cohort = await docsStore.getCohort(req.params.cohort);
    if (!cohort) return res.status(404).json({ message: '没有找到这一期招新' });
    if (!cohort.submission.open) return res.status(403).json({ message: cohort.submission.reason || '当前不接收提交' });
    req.cohort = cohort;
    next();
  } catch (error) {
    next(error);
  }
};

// Uploads go to a temporary folder on disk (next to the stored files, so moving them is a rename), not into memory:
// the code-and-results zip can be 100MB and several students may upload at once.
const submissionTemporaryDirectory = path.join(dataDirectory, 'recruit-submissions', 'tmp');
// A minimal disk storage: `pipeline` closes the file even when the student's connection drops mid-upload,
// so an interrupted upload never leaves an open file holding disk space.
const temporaryDiskStorage = {
  _handleFile(_req, file, done) {
    mkdir(submissionTemporaryDirectory, { recursive: true }).then(() => {
      const target = path.join(submissionTemporaryDirectory, `${crypto.randomUUID()}.upload`);
      const output = createWriteStream(target, { flags: 'wx' });
      pipeline(file.stream, output, (error) => {
        if (error) {
          rm(target, { force: true }).finally(() => done(error));
          return;
        }
        done(null, { path: target, size: output.bytesWritten });
      });
    }, done);
  },
  _removeFile(_req, file, done) {
    rm(file.path, { force: true }).then(() => done(null), done);
  },
};
const submissionUpload = multer({
  storage: temporaryDiskStorage,
  limits: { fileSize: ATTACHMENT_MAX_FILE_BYTES, files: 2, fields: 10, fieldSize: 8 * 1024 },
  defParamCharset: 'utf8',
});

// Leftovers from an upload that was cut off by a restart.
rm(submissionTemporaryDirectory, { recursive: true, force: true }).catch(() => {});

// Files sent in pieces before the submission (see server/chunked-uploads.js). Requests through the reverse proxy are cut
// off after 60 seconds, so a whole report plus zip in one request fails on a slow network.
const chunkedUploads = createChunkedUploads(submissionTemporaryDirectory);
setInterval(() => { chunkedUploads.sweep().catch(() => {}); }, 10 * 60 * 1000).unref();

app.post('/api/recruit/:cohort/uploads', requireApplicant, requireOpenCohort, async (req, res, next) => {
  try {
    const { kind, name, size } = req.body || {};
    res.status(201).json(await chunkedUploads.start({ owner: req.applicant.id, kind, name, size }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/recruit/uploads/:id', requireApplicant, (req, res, next) => {
  try {
    res.json(chunkedUploads.status(req.params.id, req.applicant.id));
  } catch (error) {
    next(error);
  }
});

app.put('/api/recruit/uploads/:id', requireApplicant, express.raw({ type: 'application/octet-stream', limit: MAX_CHUNK_BYTES }), async (req, res, next) => {
  try {
    const data = Buffer.isBuffer(req.body) ? req.body : null;
    res.json(await chunkedUploads.append({ id: req.params.id, owner: req.applicant.id, offset: req.query.offset, data }));
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ message: error.message, received: error.received });
    next(error);
  }
});

const uploadedFiles = (req) => [...(req.files?.file || []), ...(req.files?.attachment || []), ...(req.takenUploads || [])];
const removeUploads = (req) => Promise.all(uploadedFiles(req).map((file) => rm(file.path, { force: true })));

// A file for the submission: one uploaded in pieces beforehand (by id), or one sent in this request (older pages).
const submittedFile = async (req, field, uploadField, kind) => {
  const uploadId = typeof req.body?.[uploadField] === 'string' ? req.body[uploadField] : '';
  if (uploadId) {
    const taken = await chunkedUploads.take({ id: uploadId, owner: req.applicant.id, kind });
    (req.takenUploads ||= []).push(taken);
    return taken;
  }
  const [sent] = req.files?.[field] || [];
  return sent || null;
};

const receiveSubmissionFile = (req, res, next) => {
  submissionUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'attachment', maxCount: 1 }])(req, res, (error) => {
    if (!error) return next();
    removeUploads(req).catch(() => {});
    if (!(error instanceof multer.MulterError)) return next(error);
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? `单个文件不能超过 ${ATTACHMENT_MAX_FILE_BYTES / 1024 / 1024}MB`
      : error.code === 'LIMIT_UNEXPECTED_FILE' || error.code === 'LIMIT_FILE_COUNT' ? '只能提交一份报告和一个压缩包' : '提交失败，请检查表单后重试';
    res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message });
  });
};

app.post('/api/recruit/:cohort/submissions', requireApplicant, limitSubmissions, requireOpenCohort, receiveSubmissionFile, async (req, res, next) => {
  try {
    // Who is applying comes from the account, never from the form: the same person always submits under the same identity.
    const { name, student_id: studentId, grade, major } = req.applicant;
    const fields = normalizeSubmissionFields({ ...req.body, name, student_id: studentId, grade, major }, req.cohort.submission);
    const report = await submittedFile(req, 'file', 'report_upload', 'report');
    const attachment = await submittedFile(req, 'attachment', 'attachment_upload', 'attachment');
    // Until the paper choice locks the report is optional: submitting without one records the chosen paper.
    const lock = req.cohort.submission.directionLock;
    const reportRequired = !lock || lock.locked;
    if (report && report.size > SUBMISSION_MAX_FILE_BYTES) return res.status(413).json({ message: `报告文件不能超过 ${SUBMISSION_MAX_FILE_BYTES / 1024 / 1024}MB` });
    const file = report ? { originalname: report.originalname, buffer: await readFile(report.path) } : null;
    const record = await submissionStore.add({
      cohort: req.cohort.id,
      fields,
      file,
      attachment: attachment ? { path: attachment.path, originalname: attachment.originalname, size: attachment.size } : null,
      applicantId: req.applicant.id,
      lockDirection: Boolean(lock?.locked),
      reportRequired,
    });
    res.status(201).json({ id: record.id, created_at: record.created_at, final_name: record.final_name, has_report: record.has_report, attachment_name: record.attachment_name || '', version: record.version });
  } catch (error) {
    next(error);
  } finally {
    removeUploads(req).catch(() => {});
  }
});

app.get('/api/recruit/submissions/:id/attachment', requireAuth, async (req, res, next) => {
  try {
    const entry = await submissionStore.getAttachment(req.params.id);
    if (!entry) return res.status(404).json({ message: '这份提交没有压缩包' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(entry.filePath, entry.downloadName, (error) => {
      if (error && !res.headersSent) res.status(404).json({ message: '文件不存在' });
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/recruit/:cohort/submissions', requireAuth, async (req, res, next) => {
  try {
    if (!await docsStore.getCohort(req.params.cohort)) return res.status(404).json({ message: '没有找到这一期招新' });
    res.json(await submissionStore.list(req.params.cohort, { includeContact: req.auth.role === 'admin' }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/recruit/submissions/:id/file', requireAuth, async (req, res, next) => {
  try {
    const entry = await submissionStore.getFile(req.params.id);
    if (!entry) return res.status(404).json({ message: '没有找到这份提交' });
    const onError = (error) => {
      if (error && !res.headersSent) res.status(404).json({ message: '文件不存在' });
    };
    const extension = path.extname(entry.downloadName).toLowerCase();
    const isMarkup = MARKUP_EXTENSIONS.has(extension);
    res.setHeader('Cache-Control', 'private, no-store');
    // Submitted HTML is untrusted: it must never be served as a page on this origin.
    if (isMarkup) res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    if (req.query.download === '1') return res.download(entry.filePath, entry.downloadName, onError);
    res.type(isMarkup ? '.txt' : extension);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(entry.downloadName)}`);
    res.sendFile(entry.filePath, { headers: { 'Content-Type': res.get('Content-Type') } }, onError);
  } catch (error) {
    next(error);
  }
});

app.delete('/api/recruit/submissions/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!await submissionStore.remove(req.params.id)) return res.status(404).json({ message: '没有找到这份提交' });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

const runUpload = (middleware, tooLargeMessage) => (req, res, next) => {
  middleware(req, res, (error) => {
    if (!error) return next();
    if (!(error instanceof multer.MulterError)) return next(error);
    const message = error.code === 'LIMIT_FILE_SIZE' ? tooLargeMessage
      : error.code === 'LIMIT_FILE_COUNT' || error.code === 'LIMIT_UNEXPECTED_FILE' ? '一次上传的文件太多' : '上传失败，请检查后重试';
    res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ message });
  });
};

const markdownUpload = runUpload(multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1, fields: 5 }, defParamCharset: 'utf8' }).single('file'), 'Markdown 文件不能超过 2MB');
const assetUpload = runUpload(multer({ storage: multer.memoryStorage(), limits: { fileSize: ASSET_MAX_BYTES, files: 20, fields: 5 }, defParamCharset: 'utf8' }).array('files', 20), `单个文件不能超过 ${ASSET_MAX_BYTES / 1024 / 1024}MB`);

app.get('/api/admin/recruit/applicants', requireAdmin, async (_req, res, next) => {
  try {
    const [applicants, submissions] = await Promise.all([applicantStore.list(), submissionStore.list()]);
    const counts = new Map();
    for (const submission of submissions) {
      const key = String(submission.student_id).toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    res.json(applicants.map(({ session_version: _version, ...applicant }) => ({ ...applicant, submission_count: counts.get(applicant.student_id.toLowerCase()) || 0 })));
  } catch (error) {
    next(error);
  }
});

// Records the paper of a student who forgot to choose one; refused when the student already submitted something.
app.post('/api/admin/recruit/:cohort/choices', requireAdmin, requireOpenCohort, async (req, res, next) => {
  try {
    const { applicant_id: applicantId, direction } = req.body || {};
    const applicant = await applicantStore.getById(String(applicantId || ''));
    if (!applicant) return res.status(404).json({ message: '没有找到这个报名账号' });
    if (!req.cohort.submission.directions.includes(direction)) return res.status(400).json({ message: '论文不在可选范围内' });
    res.status(201).json(await submissionStore.registerChoice({ cohort: req.cohort.id, applicant, direction }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/applicants/:id/reset-password', requireAdmin, async (req, res, next) => {
  try {
    const { applicant, password } = await applicantStore.resetPassword(req.params.id);
    res.json({ student_id: applicant.student_id, name: applicant.name, password });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/recruit/applicants/:id', requireAdmin, async (req, res, next) => {
  try {
    if (!await applicantStore.remove(req.params.id)) return res.status(404).json({ message: '没有找到这个账号' });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/recruit/cohorts', requireAdmin, async (_req, res, next) => {
  try {
    res.json(await docsStore.readCohortsForAdmin());
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/recruit/cohorts', requireAdmin, async (req, res, next) => {
  try {
    res.json(await docsStore.saveCohorts(req.body?.cohorts));
  } catch (error) {
    next(error);
  }
});

const sendCohortState = async (res, cohortId, extra = {}) => {
  const cohort = (await docsStore.readCohortsForAdmin()).find((item) => item.id === cohortId);
  res.json({ cohort, ...extra });
};

app.put('/api/admin/recruit/:cohort/rename', requireAdmin, async (req, res, next) => {
  try {
    const id = await docsStore.renameCohort(req.params.cohort, req.body?.id);
    try {
      await submissionStore.renameCohort(req.params.cohort, id);
    } catch (error) {
      await docsStore.renameCohort(id, req.params.cohort);
      throw error;
    }
    res.json({ id, cohorts: await docsStore.readCohortsForAdmin() });
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/recruit/:cohort/submissions-open', requireAdmin, async (req, res, next) => {
  try {
    if (typeof req.body?.open !== 'boolean') return res.status(400).json({ message: '请指定开启或关闭' });
    await docsStore.setSubmissionsOpen(req.params.cohort, req.body.open);
    res.json((await docsStore.readCohortsForAdmin()).find((cohort) => cohort.id === req.params.cohort));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/:cohort/publish', requireAdmin, async (req, res, next) => {
  try {
    const result = await docsStore.publishCohort(req.params.cohort, { drafts: req.body?.drafts !== false });
    await sendCohortState(res, req.params.cohort, result);
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/:cohort/schedule', requireAdmin, async (req, res, next) => {
  try {
    await docsStore.scheduleCohort(req.params.cohort, { publishAt: req.body?.publish_at, drafts: req.body?.drafts !== false });
    await sendCohortState(res, req.params.cohort);
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/recruit/:cohort/schedule', requireAdmin, async (req, res, next) => {
  try {
    await docsStore.cancelSchedule(req.params.cohort);
    await sendCohortState(res, req.params.cohort);
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/:cohort/unpublish', requireAdmin, async (req, res, next) => {
  try {
    await docsStore.unpublishCohort(req.params.cohort);
    await sendCohortState(res, req.params.cohort);
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/recruit/:cohort/pages', requireAdmin, async (req, res, next) => {
  try {
    res.json(await docsStore.listPagesForAdmin(req.params.cohort));
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/recruit/:cohort/pages-order', requireAdmin, async (req, res, next) => {
  try {
    await docsStore.reorderPages(req.params.cohort, req.body?.pages);
    res.json(await docsStore.listPagesForAdmin(req.params.cohort));
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/recruit/:cohort/pages/:slug', requireAdmin, async (req, res, next) => {
  try {
    const page = await docsStore.getPageForAdmin(req.params.cohort, req.params.slug);
    if (!page) return res.status(404).json({ message: '没有找到这篇文档' });
    res.json(page);
  } catch (error) {
    next(error);
  }
});

app.put('/api/admin/recruit/:cohort/pages/:slug', requireAdmin, async (req, res, next) => {
  try {
    await docsStore.savePage(req.params.cohort, req.params.slug, req.body || {});
    res.json(await docsStore.getPageForAdmin(req.params.cohort, req.params.slug));
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/recruit/:cohort/pages/:slug', requireAdmin, async (req, res, next) => {
  try {
    if (!await docsStore.deletePage(req.params.cohort, req.params.slug)) return res.status(404).json({ message: '没有找到这篇文档' });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/:cohort/import', requireAdmin, markdownUpload, async (req, res, next) => {
  try {
    const file = req.file;
    if (!file?.buffer?.length) return res.status(400).json({ message: '请选择 .md 文件' });
    if (!/\.(md|markdown)$/i.test(file.originalname)) return res.status(400).json({ message: '只能导入 .md 文件' });
    if (file.buffer.subarray(0, 8192).includes(0)) return res.status(400).json({ message: '这不是文本文件' });
    const result = await docsStore.importPage(req.params.cohort, { filename: file.originalname, text: file.buffer.toString('utf8'), overwrite: req.body?.overwrite === 'true' });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/recruit/:cohort/assets', requireAdmin, async (req, res, next) => {
  try {
    res.json(await docsStore.listAssets(req.params.cohort));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/recruit/:cohort/assets', requireAdmin, assetUpload, async (req, res, next) => {
  try {
    if (!req.files?.length) return res.status(400).json({ message: '请选择要上传的文件' });
    const uploaded = [];
    const failed = [];
    for (const file of req.files) {
      try {
        uploaded.push(await docsStore.saveAsset(req.params.cohort, { directory: req.body?.directory || 'assets', filename: file.originalname, buffer: file.buffer }));
      } catch (error) {
        if (!error.status) throw error;
        failed.push({ name: file.originalname, message: error.message });
      }
    }
    res.status(uploaded.length ? 201 : 400).json({ uploaded, failed, message: uploaded.length ? '' : failed[0]?.message || '上传失败' });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/admin/recruit/:cohort/assets', requireAdmin, async (req, res, next) => {
  try {
    if (!await docsStore.deleteAsset(req.params.cohort, String(req.query.path || ''))) return res.status(404).json({ message: '没有找到这个文件' });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.get('/api/entities/:entity', async (req, res, next) => {
  try {
    const records = await store.list(req.params.entity, req.query.sort, req.query.limit);
    if (req.params.entity === 'Album') {
      const auth = await resolveSession(req);
      if (auth) return res.json(records);
      return res.status(401).json({ message: '请先登录账号查看相册' });
    }
    if (req.params.entity !== 'Member') return res.json(records);
    const auth = await resolveSession(req);
    if (auth?.role !== 'admin') return res.json(records.filter(isPublicMember));
    const accounts = await memberAccountStore.listSummaries();
    const accountByMember = new Map(accounts.map((account) => [account.member_id, account]));
    res.json(records.map((member) => withMemberAccount(member, accountByMember.get(member.id))));
  } catch (error) {
    next(error);
  }
});

app.post('/api/entities/:entity', requireAdmin, async (req, res, next) => {
  try {
    const payload = await enrichEntityPayload(req.params.entity, req.body || {});
    if (req.params.entity !== 'Member') return res.status(201).json(await store.create(req.params.entity, payload));
    const { memberPayload, accountConfig } = splitMemberAccountPayload(payload);
    if (!String(accountConfig.account || '').trim()) return res.status(400).json({ message: '新增成员必须填写学号或工号' });
    const denied = checkMemberAccountChange({ auth: req.auth, target: null, config: accountConfig });
    if (denied) return res.status(403).json({ message: denied });
    const member = await store.create('Member', {
      ...memberPayload,
      profile_status: memberPayload.photo_url ? 'published' : 'draft',
    });
    try {
      const account = await memberAccountStore.createForMember(member.id, accountConfig.account, { active: accountConfig.active, admin: accountConfig.admin === true });
      res.status(201).json(withMemberAccount(member, account));
    } catch (error) {
      await store.remove('Member', member.id).catch(() => {});
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

app.put('/api/entities/:entity/:id', requireAdmin, async (req, res, next) => {
  try {
    const payload = await enrichEntityPayload(req.params.entity, req.body || {});
    if (req.params.entity !== 'Member') return res.json(await store.update(req.params.entity, req.params.id, payload));
    const previous = await store.get('Member', req.params.id);
    if (!previous) return res.status(404).json({ message: 'Record not found' });
    const { memberPayload, accountConfig } = splitMemberAccountPayload(payload);
    const denied = checkMemberAccountChange({ auth: req.auth, target: await memberAccountStore.getByMemberId(req.params.id), config: accountConfig });
    if (denied) return res.status(403).json({ message: denied });
    const resultingPhoto = Object.hasOwn(memberPayload, 'photo_url') ? memberPayload.photo_url : previous.photo_url;
    const nextMemberPayload = {
      ...memberPayload,
      profile_status: previous.profile_status === 'hidden'
        ? 'hidden'
        : resultingPhoto ? 'published' : 'draft',
    };
    const member = await store.update('Member', req.params.id, nextMemberPayload);
    try {
      const account = await memberAccountStore.configureForMember(member.id, accountConfig);
      res.json(withMemberAccount(member, account));
    } catch (error) {
      await store.update('Member', req.params.id, previous).catch(() => {});
      throw error;
    }
  } catch (error) {
    next(error);
  }
});

app.delete('/api/entities/:entity/:id', requireAdmin, async (req, res, next) => {
  try {
    if (req.params.entity === 'Member') {
      const denied = checkMemberDeletion({ auth: req.auth, target: await memberAccountStore.getByMemberId(req.params.id) });
      if (denied) return res.status(403).json({ message: denied });
    }
    const result = await store.remove(req.params.entity, req.params.id);
    if (req.params.entity === 'Member') await memberAccountStore.removeForMember(req.params.id);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

const MEMBER_SELF_EDITABLE_FIELDS = new Set([
  'major',
  'hometown',
  'hobbies',
  'research_interests',
  'bio',
  'competition_awards',
  'research_achievements',
  'email',
  'personal_homepage',
  'experiences',
  'message_to_juniors',
]);

app.get('/api/member/profile', requireMember, (req, res) => {
  res.json(req.auth.member);
});

app.put('/api/member/profile', requireMember, async (req, res, next) => {
  if (req.auth.account.must_change_password) return res.status(403).json({ message: '请先修改初始密码' });
  try {
    const payload = Object.fromEntries(
      Object.entries(req.body || {}).filter(([field]) => MEMBER_SELF_EDITABLE_FIELDS.has(field)),
    );
    if (!req.auth.member.graduated) delete payload.message_to_juniors;
    res.json(await store.update('Member', req.auth.member.id, payload));
  } catch (error) {
    next(error);
  }
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (!allowedUploadExtensions.has(extension) || blockedUploadMimeTypes.has(file.mimetype.toLowerCase())) {
      const error = new Error('不支持该文件类型');
      error.status = 400;
      callback(error);
      return;
    }
    callback(null, true);
  },
});

app.get('/api/bilibili/preview', async (req, res, next) => {
  try {
    res.json(await fetchBilibiliMetadata(req.query.url));
  } catch (error) {
    next(error);
  }
});

app.get('/api/bilibili/cover', async (req, res, next) => {
  try {
    const cover = await fetchBilibiliCover(req.query.url);
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.type(cover.contentType).send(cover.buffer);
  } catch (error) {
    next(error);
  }
});

app.get('/api/resource/cover', async (req, res, next) => {
  try {
    const cover = await fetchResourceCover(req.query.url);
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.type(cover.contentType).send(cover.buffer);
  } catch (error) { next(error); }
});

const optimizableImageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif']);

const persistUpload = async (file) => {
  const extension = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '');
  const basename = `${Date.now()}-${crypto.randomUUID()}`;
  const isOptimizableImage = file.mimetype.startsWith('image/') && optimizableImageExtensions.has(extension);

  if (!isOptimizableImage) {
    const filename = `${basename}${extension}`;
    const filePath = path.join(uploadsDirectory, filename);
    await writeFile(filePath, file.buffer);
    if (extension === '.pdf') {
      const previewPrefix = path.join(uploadsDirectory, `${basename}-preview`);
      const previewPng = `${previewPrefix}.png`;
      const coverFilename = `${basename}-cover.webp`;
      try {
        await execFileAsync('pdftoppm', ['-f', '1', '-singlefile', '-scale-to-x', '1280', '-scale-to-y', '-1', '-png', filePath, previewPrefix], { timeout: 15000, maxBuffer: 1024 * 1024 });
        await sharp(previewPng).webp({ quality: 84, effort: 4 }).toFile(path.join(uploadsDirectory, coverFilename));
        return { file_url: `/uploads/${filename}`, thumbnail_url: `/uploads/${coverFilename}` };
      } catch (error) {
        console.warn('PDF preview generation skipped:', error.message);
      } finally {
        await rm(previewPng, { force: true }).catch(() => {});
      }
    }
    return { file_url: `/uploads/${filename}` };
  }

  try {
    const metadata = await sharp(file.buffer).metadata();
    const image = sharp(file.buffer)
      .rotate()
      .resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true });
    const optimizedBuffer = metadata.format === 'png'
      ? await image.webp({ lossless: true, effort: 4 }).toBuffer()
      : await image.webp({ quality: 86, effort: 4, smartSubsample: true }).toBuffer();
    const originalFilename = `${basename}${extension}`;
    const optimizedFilename = `${basename}.webp`;

    await Promise.all([
      writeFile(path.join(originalUploadsDirectory, originalFilename), file.buffer),
      writeFile(path.join(uploadsDirectory, optimizedFilename), optimizedBuffer),
    ]);

    return {
      file_url: `/uploads/${optimizedFilename}`,
      original_file_url: `/uploads/originals/${originalFilename}`,
    };
  } catch {
    const error = new Error('图片处理失败，请检查图片文件是否完整');
    error.status = 400;
    throw error;
  }
};

const ALBUM_EDITABLE_FIELDS = new Set(['title', 'date', 'category', 'location', 'description', 'images']);

const albumPayloadFromRequest = (body = {}) => Object.fromEntries(
  Object.entries(body).filter(([field]) => ALBUM_EDITABLE_FIELDS.has(field)),
);

const ensureContributorAccountReady = (req, res) => {
  if (req.auth.member && req.auth.account.must_change_password) {
    res.status(403).json({ message: '请先修改初始密码，再上传或投稿内容' });
    return false;
  }
  return true;
};

const contributorIdentity = (auth) => (auth.super
  ? { created_by_user_id: 'ailab-admin', created_by_name: 'AILAB 管理员', created_by_role: 'admin' }
  : { created_by_user_id: auth.member.id, created_by_name: auth.member.name, created_by_role: auth.role === 'admin' ? 'admin' : 'member' });

const contributorUploadExtensions = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.avif',
  '.pdf', '.txt', '.md', '.csv', '.zip', '.doc', '.docx',
  '.ppt', '.pptx', '.xls', '.xlsx', '.ipynb',
]);

app.post('/api/contributor-upload', requireAuth, upload.single('file'), async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  if (!req.file) return res.status(400).json({ message: '请选择文件' });
  const extension = path.extname(req.file.originalname).toLowerCase();
  if (!contributorUploadExtensions.has(extension)) return res.status(400).json({ message: '普通投稿不支持该文件类型' });
  try {
    res.status(201).json(await persistUpload(req.file));
  } catch (error) {
    next(error);
  }
});

app.post('/api/contributions/:entity', requireAuth, async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  if (!CONTRIBUTION_ENTITY_NAMES.has(req.params.entity)) return res.status(404).json({ message: '不支持该投稿类型' });
  try {
    let payload = normalizeContentContribution(req.params.entity, req.body || {});
    if (req.params.entity === 'QA') {
      const existing = await store.list('QA', 'order_index', 5000);
      payload.order_index = existing.reduce((maximum, item) => Math.max(maximum, Number(item.order_index) || 0), 0) + 1;
    }
    payload = await enrichEntityPayload(req.params.entity, payload);
    res.status(201).json(await store.create(req.params.entity, { ...payload, ...contributorIdentity(req.auth) }));
  } catch (error) {
    next(error);
  }
});

const validateAlbumContribution = (payload) => {
  if (!String(payload.title || '').trim()) return '请填写相册标题';
  if (!String(payload.date || '').trim()) return '请选择拍摄或活动时间';
  if (!String(payload.description || '').trim()) return '请填写相册描述';
  if (!['activity', 'club_life'].includes(payload.category)) return '请选择相册分类';
  if (!Array.isArray(payload.images) || payload.images.length === 0) return '请至少上传一张照片';
  if (payload.images.some((image) => !String(image?.url || '').startsWith('/uploads/'))) return '相册中包含无效的照片地址';
  return '';
};

const canDeleteAlbum = (auth, album) => (
  auth.role === 'admin' || (Boolean(auth.member) && album.created_by_user_id === auth.member.id)
);

app.post('/api/album-photos', requireAuth, upload.array('files', 20), async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ message: '请选择照片' });
  if (files.some((file) => !file.mimetype.startsWith('image/') || !optimizableImageExtensions.has(path.extname(file.originalname).toLowerCase()))) {
    return res.status(400).json({ message: '相册仅支持 PNG、JPG、WEBP 或 AVIF 图片' });
  }
  try {
    const uploaded = await Promise.all(files.map((file) => persistUpload(file)));
    res.status(201).json(uploaded);
  } catch (error) {
    next(error);
  }
});

app.post('/api/albums', requireAuth, async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  try {
    const payload = albumPayloadFromRequest(req.body || {});
    const validationMessage = validateAlbumContribution(payload);
    if (validationMessage) return res.status(400).json({ message: validationMessage });
    const creator = contributorIdentity(req.auth);
    const securedPayload = {
      ...payload,
      images: applyHomeSelectionPolicy(req.auth.role, payload.images, []),
    };
    res.status(201).json(await store.create('Album', { ...securedPayload, ...creator }));
  } catch (error) {
    next(error);
  }
});

app.put('/api/albums/:id', requireAuth, async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  try {
    const album = await store.get('Album', req.params.id);
    if (!album) return res.status(404).json({ message: '相册不存在' });
    const payload = albumPayloadFromRequest(req.body || {});
    const validationMessage = validateAlbumContribution({ ...album, ...payload });
    if (validationMessage) return res.status(400).json({ message: validationMessage });
    const securedPayload = Object.hasOwn(payload, 'images')
      ? { ...payload, images: applyHomeSelectionPolicy(req.auth.role, payload.images, album.images || []) }
      : payload;
    res.json(await store.update('Album', album.id, securedPayload));
  } catch (error) {
    next(error);
  }
});

app.delete('/api/albums/:id', requireAuth, async (req, res, next) => {
  if (!ensureContributorAccountReady(req, res)) return;
  try {
    const album = await store.get('Album', req.params.id);
    if (!album) return res.status(404).json({ message: '相册不存在' });
    if (!canDeleteAlbum(req.auth, album)) return res.status(403).json({ message: '只能删除自己创建的相册' });
    res.json(await store.remove('Album', album.id));
  } catch (error) {
    next(error);
  }
});

app.patch('/api/albums/:id/photos/:photoId/home-featured', requireAdmin, async (req, res, next) => {
  if (typeof req.body?.is_home_featured !== 'boolean') return res.status(400).json({ message: '请选择是否在主页展示' });
  try {
    const album = await store.get('Album', req.params.id);
    if (!album) return res.status(404).json({ message: '相册不存在' });
    const images = Array.isArray(album.images) ? album.images.map((image) => ({ ...image })) : [];
    const photo = images.find((image) => image.id === req.params.photoId);
    if (!photo) return res.status(404).json({ message: '照片不存在' });
    photo.is_home_featured = req.body.is_home_featured;
    res.json(await store.update('Album', album.id, { images }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/member/photo', requireMember, upload.single('file'), async (req, res, next) => {
  if (req.auth.account.must_change_password) return res.status(403).json({ message: '请先修改初始密码' });
  if (!req.file) return res.status(400).json({ message: '请选择照片' });
  if (!req.file.mimetype.startsWith('image/') || !optimizableImageExtensions.has(path.extname(req.file.originalname).toLowerCase())) {
    return res.status(400).json({ message: '成员照片仅支持 PNG、JPG、WEBP 或 AVIF' });
  }
  try {
    const uploadResult = await persistUpload(req.file);
    const member = await store.update('Member', req.auth.member.id, {
      photo_url: uploadResult.file_url,
      profile_status: 'published',
    });
    res.status(201).json(member);
  } catch (error) {
    next(error);
  }
});

app.post('/api/upload', requireAdmin, upload.single('file'), async (req, res, next) => {
  if (!req.file) return res.status(400).json({ message: '请选择文件' });
  try {
    res.status(201).json(await persistUpload(req.file));
  } catch (error) {
    next(error);
  }
});

app.use('/api', (_req, res) => {
  res.status(404).json({ message: 'API endpoint not found' });
});

if (isDevelopment) {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({ server: { middlewareMode: true, hmr: { server: httpServer } }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  if (!existsSync(path.join(distDirectory, 'index.html'))) {
    console.error('Missing dist/index.html. Run npm run build first.');
    process.exit(1);
  }
  app.use('/assets', express.static(path.join(distDirectory, 'assets'), {
    fallthrough: false,
    immutable: true,
    maxAge: '1y',
  }));
  app.use(express.static(distDirectory, {
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      if (path.basename(filePath) === 'index.html') res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(distDirectory, 'index.html'), {
      headers: { 'Cache-Control': 'no-cache' },
    });
  });
}

app.use((error, _req, res, _next) => {
  console.error(error);
  if (error instanceof multer.MulterError) {
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ message: error.code === 'LIMIT_FILE_SIZE' ? '文件不能超过 25MB' : '文件上传失败' });
  }
  // Unexpected errors (disk full, file system paths…) are logged above but never shown to visitors.
  if (!error.status) return res.status(500).json({ message: '服务器出了点问题，请稍后重试；如果一直失败，请联系实验室' });
  res.status(error.status).json({ message: error.message || '请求失败' });
});

httpServer.listen(port, () => {
  console.log(`AILAB website listening on http://localhost:${port}`);
});
