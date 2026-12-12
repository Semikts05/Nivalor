'use strict';

const {
    Client, GatewayIntentBits, Partials, AuditLogEvent, ActivityType, ChannelType, MessageFlags,
    SnowflakeUtil, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits
} = require('discord.js');
const http = require('node:http');

// ===== CONFIG =====
const { DISCORD_TOKEN, PORT = 3000 } = process.env;
const LOG_CHANNEL_ID = process.env.LOG_CHANNEL_ID || '1555046691890012191';

const FB_PROXY_DOMAINS = ['facebed.seria.moe', 'facebed.com'];
const IG_APP_ID = '936619743392459';
const IG_DOC_ID = process.env.IG_DOC_ID || '25531498899829322';
const CACHE_TTL = 10 * 60 * 1000;
const UA = {
    google: 'Googlebot/2.1 (+http://www.google.com/bot.html)',
    chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
    discord: 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)'
};

// สแปม: ข้อความ @everyone + รูปภาพ ครบ 4 ข้อความใน 90 วินาที -> Timeout 10 นาที
const SPAM_WINDOW_MS = 90 * 1000;
const SPAM_THRESHOLD = 4;
const SPAM_TIMEOUT_MS = 10 * 60 * 1000;
const LOOKBACK_MS = 60 * 60 * 1000;
const CLEAR_PERMISSIONS = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageMessages
];

// ===== WEB SERVER (สำหรับ Render) =====
http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('ระบบเก็บ Log 24 ชั่วโมงกำลังทำงาน!');
}).listen(PORT, () => console.log(`Server is running on port ${PORT}`));

// ===== DISCORD CLIENT =====
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ],
    partials: [Partials.Channel, Partials.Message]
});

// ===== HELPERS =====
const thaiFormat = options => new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', ...options });
const dateFormat = thaiFormat({ day: 'numeric', month: 'numeric', year: 'numeric' });
const dateTimeFormat = thaiFormat({
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
});

function limitText(text, max) {
    const value = String(text ?? '');
    return value.length <= max ? value : `${value.slice(0, max - 3)}...`;
}

// ข้อความที่ไม่แท็กใคร
const silent = content => ({ content, allowedMentions: { parse: [] } });
const send = (channel, content) => channel.send(silent(content)).catch(console.error);

async function getLogChannel(guild) {
    const channel = guild.channels.cache.get(LOG_CHANNEL_ID) ??
        await guild.channels.fetch(LOG_CHANNEL_ID).catch(() => null);
    return channel?.isTextBased() && channel.send ? channel : null;
}

// ===== HTML / HTTP HELPERS =====
const cleanUrl = url => url.replace(/[),.!?;:'"]+$/, '');
const absoluteUrl = (url, base) => (url && URL.parse(url, base)?.href) || null;

function decodeHtml(text = '') {
    const named = { quot: '"', amp: '&', lt: '<', gt: '>' };
    return String(text).replace(/&(?:#x([\da-f]+)|#(\d+)|(quot|amp|lt|gt));/gi, (match, hex, dec, name) => {
        if (name) return named[name.toLowerCase()];
        const code = parseInt(hex ?? dec, hex ? 16 : 10);
        return code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    });
}

const stripHtml = (text = '') => decodeHtml(
    String(text).replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]*>/g, '').replace(/\n{3,}/g, '\n\n').trim()
);

// คืนค่า meta ตัวแรกที่ไม่ว่าง ตามลำดับชื่อที่ให้มา
function getMeta(html, ...names) {
    const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
    for (const name of names) {
        for (const tag of tags) {
            if (tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1].toLowerCase() !== name) continue;
            const content = tag.match(/\bcontent\s*=\s*(["'])(.*?)\1/is)?.[2].trim();
            if (content) return decodeHtml(content);
        }
    }
    return null;
}

function parseJson(text) {
    try { return JSON.parse(text); } catch { return null; }
}

// ตัด object JSON ที่เริ่มตรงตำแหน่ง start ออกมา
function extractJson(text, start) {
    if (start < 0 || text[start] !== '{') return null;
    let depth = 0;
    let inString = false;
    for (let i = start; i < text.length; i++) {
        const char = text[i];
        if (inString) {
            if (char === '\\') i++;
            else if (char === '"') inString = false;
        } else if (char === '"') inString = true;
        else if (char === '{') depth++;
        else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
}

async function fetchText(url, options) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(15000), ...options });
        if (!response.ok) {
            console.log(`ตอบ ${response.status}: ${url}`);
            return null;
        }
        return { body: await response.text(), url: response.url || url };
    } catch (error) {
        console.log(`Request ไม่สำเร็จ ${url}: ${error.message}`);
        return null;
    }
}

// ===== INSTAGRAM =====
function fromApiMedia(node) {
    const user = node.user ?? node.owner ?? {};
    const image = item =>
        item?.image_versions2?.candidates?.[0]?.url || item?.display_uri || item?.display_url || null;
    return {
        username: user.username,
        fullName: user.full_name,
        profilePicUrl: user.profile_pic_url,
        caption: node.caption?.text,
        likes: node.like_count ?? node.edge_media_preview_like?.count ?? node.edge_liked_by?.count,
        comments: node.comment_count ?? node.edge_media_to_comment?.count,
        takenAt: node.taken_at ?? node.taken_at_timestamp,
        images: node.carousel_media?.length ? node.carousel_media.map(image) : [image(node)]
    };
}

function fromGraphql(node, owner = node.owner) {
    const children = node.edge_sidecar_to_children?.edges;
    const fallback = node.display_url || node.thumbnail_src || null;
    return {
        username: owner?.username,
        fullName: owner?.full_name,
        profilePicUrl: owner?.profile_pic_url,
        caption: node.edge_media_to_caption?.edges?.[0]?.node.text,
        likes: node.edge_media_preview_like?.count ?? node.edge_liked_by?.count,
        comments: node.edge_media_to_comment?.count,
        takenAt: node.taken_at_timestamp,
        images: children?.length ? children.map(edge => edge.node.display_url || fallback) : [fallback]
    };
}

function fromOpenGraph(html, baseUrl) {
    const title = getMeta(html, 'og:title', 'twitter:title') ?? '';
    const description = getMeta(html, 'og:description', 'twitter:description') ?? '';
    const image = getMeta(html, 'og:image', 'twitter:image');
    const author = title.match(/^(.+?)\s*\(@([^)]+)\)/);
    const username = author?.[2].trim() ??
        getMeta(html, 'og:url')?.match(/instagram\.com\/([\w.]+)\/(?:p|reel|reels|tv)\//i)?.[1];
    if (!image && !username) return null;

    const text = decodeHtml(description);
    const stats = text.match(/^([\d,.KM]+)\s+likes?,\s+([\d,.KM]+)\s+comments?/i);
    const quoted = text.match(/\bon\s+[A-Z][a-z]+\s+\d{1,2},\s+\d{4}:\s*["“](.*)["”]\s*$/s)?.[1].trim();

    return {
        username,
        fullName: author?.[1].trim(),
        caption: quoted ?? (stats ? null : stripHtml(description)),
        likes: stats?.[1],
        comments: stats?.[2],
        images: [absoluteUrl(image, baseUrl)]
    };
}

function fromPolaris(html) {
    const start = html.indexOf('"xig_polaris_media":');
    if (start < 0) return null;
    const data = parseJson(extractJson(html, html.indexOf('{', start)));
    const node = data?.if_not_gated_logged_out || (data?.media_type && data);
    return node ? fromApiMedia(node) : null;
}

async function fromGraphqlApi(code) {
    const csrf = 'A'.repeat(30);
    const page = await fetchText('https://www.instagram.com/graphql/query/', {
        method: 'POST',
        headers: {
            'User-Agent': UA.chrome,
            'Accept': '*/*',
            'Content-Type': 'application/x-www-form-urlencoded',
            'Cookie': `csrftoken=${csrf}`,
            'X-CSRFToken': csrf,
            'X-IG-App-ID': IG_APP_ID,
            'X-Asbd-Id': '129477',
            'X-Fb-Friendly-Name': 'PolarisPostActionLoadPostQueryQuery',
            'Origin': 'https://www.instagram.com',
            'Referer': `https://www.instagram.com/p/${code}/`
        },
        body: new URLSearchParams({
            av: '0', __d: 'www', __user: '0', __a: '1', __comet_req: '7', lsd: 'AVqbxe3J_YA',
            fb_api_caller_class: 'RelayModern',
            fb_api_req_friendly_name: 'PolarisPostActionLoadPostQueryQuery',
            variables: JSON.stringify({
                shortcode: code,
                fetch_comment_count: 40,
                parent_comment_count: 24,
                child_comment_count: 3,
                fetch_like_count: 10,
                fetch_tagged_user_count: null,
                fetch_preview_comment_count: 2,
                has_threaded_comments: true,
                hoisted_comment_id: null,
                hoisted_reply_id: null
            }),
            server_timestamps: 'true',
            doc_id: IG_DOC_ID
        }).toString()
    });
    const data = parseJson(page?.body)?.data;
    const node = data?.xdt_shortcode_media || data?.shortcode_media;
    return node ? fromGraphql(node) : null;
}

async function fromProfileFeed(username, code) {
    const page = await fetchText(
        `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
        { headers: { 'User-Agent': UA.chrome, 'X-IG-App-ID': IG_APP_ID } }
    );
    const user = parseJson(page?.body)?.data?.user;
    const node = user?.edge_owner_to_timeline_media?.edges?.find(edge => edge?.node?.shortcode === code)?.node;
    return node ? fromGraphql(node, { ...user, username }) : null;
}

async function fromEmbedPage(code) {
    const page = await fetchText(`https://www.instagram.com/p/${code}/embed/captioned/`, {
        headers: { 'User-Agent': UA.chrome, 'Accept-Language': 'en-US,en;q=0.9' }
    });
    if (!page) return null;
    const html = page.body;

    // gql_data อยู่ใน string ที่ถูก escape ไว้ ต้องถอด escape ก่อนแล้วจึงตัด JSON
    const start = html.indexOf('\\"gql_data\\"');
    if (start >= 0) {
        const escaped = html.slice(html.indexOf('{', start)).match(/^[^"\\]*(?:\\.[^"\\]*)*/s)[0];
        const json = parseJson(`"${escaped}"`);
        const data = json && parseJson(extractJson(json, 0));
        const node = data?.shortcode_media || data?.xdt_shortcode_media;
        if (node) return fromGraphql(node);
    }

    const image = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/i)?.[1];
    if (!image) return null;
    return {
        username: html.match(/class="UsernameText"[^>]*>([^<]+)</i)?.[1].trim(),
        images: [decodeHtml(image)]
    };
}

async function fetchInstagram(url) {
    const { pathname, search, searchParams } = new URL(url);
    let code = pathname.match(/\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([\w-]+)/i)?.[1];

    if (!code && pathname.startsWith('/share/')) {
        const response = await fetch(`https://www.instagram.com${pathname}${search}`, {
            headers: { 'User-Agent': UA.chrome },
            redirect: 'manual',
            signal: AbortSignal.timeout(10000)
        }).catch(() => null);
        const location = response?.headers.get('location');
        code = location && URL.parse(location, 'https://www.instagram.com')
            ?.pathname.match(/\/(?:p|reel|reels|tv)\/([\w-]+)/i)?.[1];
    }
    if (!code) return null;

    const page = await fetchText(`https://www.instagram.com/p/${code}/`, {
        headers: { 'User-Agent': UA.google, 'Accept-Language': 'en-US,en;q=0.9' }
    });
    const og = page && fromOpenGraph(page.body, page.url);

    // ลองทีละแหล่ง ได้ข้อมูลแล้วหยุดทันที
    const media = (page && fromPolaris(page.body))
        || await fromGraphqlApi(code)
        || (og?.username && await fromProfileFeed(og.username, code))
        || await fromEmbedPage(code)
        || (og?.images[0] && og);
    if (!media) return null;

    for (const key of ['username', 'fullName', 'caption']) media[key] ||= og?.[key];
    media.likes ??= og?.likes;
    media.comments ??= og?.comments;

    const index = Math.max(1, parseInt(searchParams.get('img_index'), 10) || 1);
    const { images, ...data } = media;
    return {
        ...data,
        type: 'instagram',
        imageUrl: images[Math.min(index, images.length) - 1] || images[0] || og?.images[0]
    };
}

// ===== FACEBOOK =====
async function fetchFacebook(url) {
    const { pathname, search, hash } = new URL(url);
    let fallback = null;

    for (const domain of FB_PROXY_DOMAINS) {
        const page = await fetchText(`https://${domain}${pathname}${search}${hash}`, {
            headers: {
                'User-Agent': UA.discord,
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
                'Accept-Language': 'en-US,en;q=0.9'
            }
        });
        if (!page) continue;

        // og:site_name: บรรทัดที่ 3 เป็นต้นไปคือยอด ❤️ 💬
        const stats = (getMeta(page.body, 'og:site_name') ?? '')
            .split('\n').map(line => line.trim()).filter(Boolean).slice(2).join(' ');
        const result = {
            type: 'facebook',
            fullName: stripHtml(getMeta(page.body, 'og:title', 'twitter:title') ?? ''),
            caption: stripHtml(getMeta(page.body, 'og:description', 'twitter:description') ?? ''),
            likes: stats.match(/(?:❤️|♥️)\s*([\d.,KM]+)/i)?.[1],
            comments: stats.match(/💬\s*([\d.,KM]+)/i)?.[1],
            imageUrl: absoluteUrl(getMeta(page.body, 'og:image', 'og:image:url', 'twitter:image'), page.url)
        };

        if (result.imageUrl) return result;
        if (result.fullName || result.caption) fallback ??= result;
    }
    return fallback;
}

// ===== SOCIAL CACHE & EMBED =====
const socialCache = new Map();

// เก็บ Promise ไว้เลย ลิงก์เดียวกันที่ส่งมาพร้อมกันจะดึงข้อมูลครั้งเดียว
function getSocialData(url) {
    if (!socialCache.has(url)) {
        const load = new URL(url).hostname.endsWith('instagram.com') ? fetchInstagram : fetchFacebook;
        socialCache.set(url, load(url)
            .catch(error => console.log(`Metadata error: ${error.message}`))
            .then(data => {
                setTimeout(() => socialCache.delete(url), data ? CACHE_TTL : 0).unref();
                return data && { ...data, originalUrl: url };
            }));
    }
    return socialCache.get(url);
}

function buildEmbed(data) {
    const { type, originalUrl, username, fullName, profilePicUrl, imageUrl, takenAt } = data;
    const isInstagram = type === 'instagram';
    const service = isInstagram ? 'Instagram' : 'Facebook';
    const owner = username && fullName
        ? `${fullName} (@${username.replace(/^@/, '')})`
        : fullName || username || service;

    const stats = [['❤️', data.likes], ['💬', data.comments]]
        .filter(([, value]) => value != null && value !== '')
        .map(([icon, value]) => `${icon} ${/^\d+$/.test(value) ? Number(value).toLocaleString('en-US') : value}`)
        .join(' • ');
    const description = [stats, limitText(stripHtml(data.caption ?? ''), 150)].filter(Boolean).join('\n\n');

    const embed = new EmbedBuilder()
        .setColor(isInstagram ? 0xE1306C : 0x1877F2)
        .setURL(originalUrl)
        .setFooter({ text: service })
        .setAuthor({ name: limitText(owner, 256), url: originalUrl, iconURL: profilePicUrl || undefined });

    if (description) embed.setDescription(description);
    if (imageUrl) embed.setImage(imageUrl);
    if (Number(takenAt) > 0) embed.setTimestamp(Number(takenAt) > 1e12 ? Number(takenAt) : takenAt * 1000);
    return embed;
}

// ===== MESSAGE DELETE LOG =====
const auditCounts = new Map();

// Discord รวมการลบซ้ำ ๆ ไว้ใน Audit Log รายการเดิมแล้วเพิ่มแค่ count จึงต้องดู count ด้วย
async function findDeleter(message) {
    if (!message.author) return null;
    try {
        const { entries } = await message.guild.fetchAuditLogs({ limit: 5, type: AuditLogEvent.MessageDelete });
        let executorId = null;
        for (const entry of entries.values()) {
            const count = entry.extra?.count ?? 1;
            const grew = count > (auditCounts.get(entry.id) ?? count);
            auditCounts.set(entry.id, count);
            if (
                entry.targetId === message.author.id &&
                entry.extra?.channel?.id === message.channelId &&
                (grew || Date.now() - entry.createdTimestamp < 8000)
            ) executorId ??= entry.executorId;
        }
        return executorId;
    } catch {
        console.log('บอทอ่าน Audit Log ไม่ได้ หรือไม่มีสิทธิ์');
        return null;
    }
}

async function logDeletion(message, { executorId, moderatorId } = {}) {
    const logChannel = message.guild && await getLogChannel(message.guild);
    if (!logChannel) return false;

    const author = message.author ? `<@${message.author.id}>` : 'ไม่ทราบผู้ใช้';
    executorId ??= await findDeleter(message);

    let executor = message.author ? `${author} ลบเอง` : 'ไม่ทราบ';
    if (executorId) executor = `<@${executorId}>`;
    if (moderatorId) executor += ` (บอทดำเนินการตามคำสั่งของ <@${moderatorId}>)`;

    const text = [
        `🗑️ ${dateFormat.format()} | ลบข้อความของ ${author}`,
        `คนลบ: ${executor} | ช่อง: <#${message.channelId}>`,
        `เนื้อหา: ${limitText(message.content, 1000) || '[ไม่มีข้อความหรือ Discord ไม่ได้ส่งเนื้อหามาให้]'}`,
        `ลิงก์ข้อความเดิม: https://discord.com/channels/${message.guild.id}/${message.channelId}/${message.id}`
    ].join('\n');
    const files = message.attachments?.map(a => `${a.name || 'ไฟล์แนบ'}: ${a.url}`).join('\n');

    // รวมเป็นข้อความเดียวถ้าไม่เกินลิมิต จะได้ยิง API น้อยลง
    const combined = files ? `${text}\n${files}` : text;
    let ok = true;
    for (const part of combined.length <= 1900 ? [combined] : [text, limitText(files, 1900)]) {
        ok = Boolean(await send(logChannel, part)) && ok;
    }
    return ok;
}

// ===== SPAM DETECTION =====
const spamHits = new Map();
const spamMutedUntil = new Map();

const hasEveryone = message => Boolean(message.mentions?.everyone || message.content?.includes('@everyone'));
const isImage = file => /^image\//i.test(file.contentType ?? '') ||
    /\.(png|jpe?g|jfif|gif|webp|bmp|avif|tiff?)(?:[?#\s]|$)/i.test(`${file.name} ${file.url}`);

function spamButtons(guildId, targetId, disabled = false) {
    const buttons = [
        ['kickclear', 'Kick and Clear', ButtonStyle.Danger],
        ['clear', 'Clear', ButtonStyle.Primary],
        ['nothing', 'Nothing', ButtonStyle.Secondary]
    ].map(([action, label, style]) => new ButtonBuilder()
        .setCustomId(`virus:${action}:${guildId}:${targetId}`)
        .setLabel(label)
        .setStyle(style)
        .setDisabled(disabled));
    return new ActionRowBuilder().addComponents(buttons);
}

async function handleSpam(message) {
    const { guild, member, author } = message;
    if (!guild || !member || !hasEveryone(message) || !message.attachments.some(isImage)) return false;

    const now = Date.now();
    const key = `${guild.id}:${author.id}`;
    if (spamMutedUntil.get(key) > now) return true;

    const hits = (spamHits.get(key) ?? []).filter(hit => now - hit.time <= SPAM_WINDOW_MS);
    hits.push({ time: now, url: message.url });
    spamHits.set(key, hits);
    if (hits.length < SPAM_THRESHOLD) return false;

    // ตั้งก่อน await เพื่อกันแจ้งเตือนซ้ำจากข้อความที่เข้ามาพร้อมกัน
    spamMutedUntil.set(key, now + SPAM_TIMEOUT_MS);

    let status = '✅ Timeout สำเร็จ 10 นาที';
    try {
        if (!member.moderatable) {
            throw new Error('บอทไม่มีสิทธิ์ Timeout สมาชิกคนนี้ โปรดตรวจสอบสิทธิ์และลำดับยศของบอท');
        }
        await member.timeout(SPAM_TIMEOUT_MS, 'ตรวจพบข้อความที่มี @everyone และรูปภาพอย่างน้อย 4 ครั้งภายใน 90 วินาที');
        spamHits.delete(key);
    } catch (error) {
        status = `❌ Timeout ไม่สำเร็จ: ${error.message}`;
        spamMutedUntil.set(key, now + 30_000); // ลองตรวจใหม่ได้หลัง 30 วินาที
        console.error('Virus Timeout Error:', error);
    }

    const logChannel = await getLogChannel(guild);
    if (!logChannel) {
        console.error('Virus Log: ไม่พบห้อง Log หรือบอทส่งข้อความในห้อง Log ไม่ได้');
        return true;
    }

    const content = [
        '🚨 **ตรวจพบข้อความเข้าข่ายสแปม @everyone**',
        '',
        `สมาชิก: ${limitText(member.displayName || author.tag, 100)} (${author.tag})`,
        `User ID: ${author.id}`,
        `จำนวน: ${hits.length} ข้อความภายใน 90 วินาที`,
        `เวลาตรวจพบ: ${dateTimeFormat.format(now)} น.`,
        `ผลการ Timeout: ${status}`,
        '',
        `ข้อความที่ทำให้ถึงเกณฑ์: ${message.url}`,
        '',
        '**หลักฐาน 4 ข้อความล่าสุดที่เข้าเงื่อนไข**',
        ...hits.slice(-4).map((hit, i) => `${i + 1}. ${hit.url}`),
        '',
        '🛡️ **แอดมินต้องการจัดการสมาชิกคนนี้อย่างไร?**',
        '**Kick and Clear** = ลบข้อความ @everyone ย้อนหลัง 1 ชั่วโมง แล้วเตะสมาชิก',
        '**Clear** = ลบเฉพาะข้อความ @everyone ย้อนหลัง 1 ชั่วโมง',
        '**Nothing** = ไม่เตะและไม่ลบข้อความ',
        'ข้อความที่บอทลบจะถูกบันทึกด้วยระบบ Message Delete Log รูปแบบเดียวกับการลบข้อความทั่วไป โดยระบุว่าบอทลบตามคำสั่งของแอดมิน'
    ].join('\n');

    await logChannel.send({ ...silent(limitText(content, 1900)), components: [spamButtons(guild.id, author.id)] })
        .catch(error => console.error('ส่ง Virus Log ไม่สำเร็จ:', error));
    return true;
}

// ===== CLEAR @EVERYONE MESSAGES FROM THE LAST HOUR =====
const skipDeleteLog = new Set(); // ข้อความที่ Clear ลบเอง จะ Log จาก clearEveryone

async function clearEveryone(guild, targetId, moderatorId) {
    const logChannel = await getLogChannel(guild);
    if (!logChannel) {
        throw new Error('ไม่พบห้อง Log หรือบอทไม่มีสิทธิ์ส่งข้อความในห้อง Log จึงหยุดการลบ');
    }

    const cutoff = Date.now() - LOOKBACK_MS;
    const me = guild.members.me ?? await guild.members.fetchMe();

    // cache มีทุกห้องและเธรดที่เปิดอยู่แล้ว เติมเฉพาะเธรดที่เก็บถาวร
    const channels = new Map(guild.channels.cache);
    await Promise.all([...guild.channels.cache.values()]
        .filter(channel => channel.threads?.fetchArchived)
        .flatMap(parent => (parent.type === ChannelType.GuildText ? ['public', 'private'] : ['public'])
            .map(type => parent.threads.fetchArchived({ type, fetchAll: true, limit: 100 })
                .then(({ threads }) => threads.forEach(thread => channels.set(thread.id, thread)))
                .catch(error => console.log(`ข้าม Archived Threads (${type}) ในห้อง ${parent.id}: ${error.message}`)))));

    // ข้ามห้องที่ข้อความล่าสุดเก่ากว่า 1 ชั่วโมง โดยไม่ต้องเรียก API
    const targets = [...channels.values()].filter(channel =>
        channel.isTextBased() &&
        channel.messages &&
        (!channel.lastMessageId || SnowflakeUtil.timestampFrom(channel.lastMessageId) >= cutoff) &&
        channel.permissionsFor(me)?.has(CLEAR_PERMISSIONS));

    const stats = { channels: targets.length, checked: 0, found: 0, deleted: 0, deleteFailures: 0, logFailures: 0, readFailures: 0 };
    const removed = [];
    const fail = (message, reason) => {
        stats.deleteFailures++;
        skipDeleteLog.delete(message.id);
        return send(logChannel, `⚠️ ลบข้อความไม่สำเร็จ: ${message.url}\nสาเหตุ: ${limitText(reason, 300)}`);
    };

    // ค้นหาและลบทุกห้องพร้อมกัน (discord.js จัดคิว rate limit ให้เอง)
    await Promise.all(targets.map(async channel => {
        const found = [];
        try {
            let before;
            while (true) {
                const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
                stats.checked += batch.size;
                found.push(...batch.filter(m =>
                    m.createdTimestamp >= cutoff && m.author?.id === targetId && hasEveryone(m)).values());
                if (batch.size < 100 || batch.last().createdTimestamp <= cutoff) break;
                before = batch.last().id;
            }
        } catch (error) {
            stats.readFailures++;
            console.warn(`อ่านประวัติห้อง ${channel.id} ไม่สำเร็จ:`, error.message);
        }

        stats.found += found.length;
        const deletable = [];
        for (const m of found) {
            if (m.deletable) deletable.push(m);
            else await fail(m, 'บอทไม่มีสิทธิ์ลบข้อความนี้');
        }

        for (let i = 0; i < deletable.length; i += 100) {
            const chunk = deletable.slice(i, i + 100);
            for (const m of chunk) {
                skipDeleteLog.add(m.id);
                setTimeout(() => skipDeleteLog.delete(m.id), 60_000).unref();
            }
            try {
                await channel.bulkDelete(chunk);
                removed.push(...chunk);
            } catch {
                // ลบแบบกลุ่มไม่ได้ ให้ลองทีละข้อความ
                for (const m of chunk) {
                    await m.delete().then(() => removed.push(m), error => fail(m, error.message));
                }
            }
        }
    }));

    // ลบสแปมให้หมดก่อนแล้วค่อยเขียน Log เพื่อไม่ให้ rate limit ของห้อง Log ถ่วงการลบ
    stats.deleted = removed.length;
    for (const m of removed) {
        if (!await logDeletion(m, { executorId: client.user.id, moderatorId })) stats.logFailures++;
    }
    return stats;
}

async function kickMember(guild, targetId, adminTag) {
    try {
        const member = await guild.members.fetch(targetId).catch(() => null);
        if (!member) return '⚠️ เตะไม่สำเร็จ: ไม่พบสมาชิกคนนี้ในเซิร์ฟเวอร์แล้ว';
        if (!member.kickable) return '❌ เตะไม่สำเร็จ: บอทไม่มีสิทธิ์เตะสมาชิกคนนี้ หรือยศของบอทต่ำกว่า/เท่ากับสมาชิก';
        await member.kick(`แอดมิน ${adminTag} เลือก Kick and Clear จากระบบตรวจจับสแปม @everyone`);
        return `✅ เตะสมาชิก <@${targetId}> ออกจากเซิร์ฟเวอร์แล้ว`;
    } catch (error) {
        console.error('Virus Kick Error:', error);
        return `❌ เตะไม่สำเร็จ: ${limitText(error.message, 250)}`;
    }
}

// ===== VOICE LOG =====
// [สถานะ, ไอคอนเปิด, ข้อความเปิด, ไอคอนปิด, ข้อความปิด, ต้องบอกชื่อห้อง]
const VOICE_TOGGLES = [
    ['selfMute', '🎙️', '**ปิดไมค์**', '🎙️', '**เปิดไมค์**'],
    ['selfDeaf', '🔈', '**ปิดหูฟัง/ลำโพง**', '🔊', '**เปิดหูฟัง/ลำโพง**'],
    ['selfVideo', '📹', 'เริ่ม **เปิดกล้อง**', '📹', '**ปิดกล้อง**', true],
    ['streaming', '🛑', 'เริ่ม **สตรีมหน้าจอ**', '🛑', '**หยุดสตรีมหน้าจอ**', true]
];

client.on('voiceStateUpdate', async (before, after) => {
    const { member } = after;
    if (!member || member.user.bot) return;

    const date = dateFormat.format();
    const who = `<@${member.id}>`;
    const room = after.channel?.name || before.channel?.name || 'ไม่ทราบห้อง';
    const lines = [];

    if (!before.channelId && after.channelId) lines.push(`${date} ${who} เข้า **${room}**`);
    else if (before.channelId && !after.channelId) lines.push(`${date} ${who} ออก **${room}**`);
    else if (before.channelId !== after.channelId) {
        lines.push(`${date} ${who} ย้ายจาก **${before.channel?.name ?? 'ไม่ทราบห้อง'}** ไป **${room}**`);
    }

    for (const [key, onIcon, onText, offIcon, offText, showRoom] of VOICE_TOGGLES) {
        if (Boolean(before[key]) === Boolean(after[key])) continue;
        const [icon, text] = after[key] ? [onIcon, onText] : [offIcon, offText];
        lines.push(`${date} ${icon} ${who} ${text}${showRoom ? ` ในห้อง **${room}**` : ''}`);
    }

    const logChannel = lines.length && await getLogChannel(after.guild);
    if (logChannel) await send(logChannel, lines.join('\n'));
});

// ===== MESSAGE DELETE / EDIT LOG =====
client.on('messageDelete', async message => {
    if (!skipDeleteLog.delete(message.id)) await logDeletion(message);
});

client.on('messageUpdate', async (before, after) => {
    if (!after.guild || after.partial || after.author.bot) return;

    let oldText = before.content;
    if (before.partial) {
        // ข้อความเก่าไม่อยู่ใน cache (เช่น ส่งก่อนบอทรีสตาร์ต) Log เฉพาะเมื่อเพิ่งถูกแก้จริง
        if (!(Date.now() - after.editedTimestamp < 60_000)) return;
        oldText = '[ไม่ทราบ ข้อความเก่าไม่อยู่ในความจำของบอท]';
    }
    if ((oldText ?? '') === (after.content ?? '')) return;

    const logChannel = await getLogChannel(after.guild);
    if (!logChannel) return;

    await send(logChannel, limitText(
        `✏️ ${dateFormat.format()} | แก้ไขข้อความ\n` +
        `ผู้ส่ง: <@${after.author.id}> | ช่อง: <#${after.channelId}>\n` +
        `ก่อนแก้: "${limitText(oldText || '[ไม่มีข้อความ]', 700)}"\n` +
        `หลังแก้: "${limitText(after.content || '[ไม่มีข้อความ]', 700)}"`,
        1900
    ));
});

// ===== MESSAGE CREATE =====
const SOCIAL_REGEX = /https?:\/\/(?:(?:www\.)?(?:instagram\.com|facebook\.com|fb\.watch)|m\.facebook\.com)\/[^\s<]+/gi;
const REPLIES = { 'นีวาลอร์': 'โฮกปิ๊บ!', Nivalor: 'GRRRR...' };

client.on('messageCreate', async message => {
    if (message.author.bot || await handleSpam(message)) return;

    const reply = options => message.reply({ ...options, allowedMentions: { repliedUser: false } });
    const urls = [...new Set(message.content.match(SOCIAL_REGEX)?.map(cleanUrl))].slice(0, 5);

    if (urls.length) {
        const found = (await Promise.all(urls.map(getSocialData))).filter(Boolean);
        if (found.length) {
            try {
                await reply({ embeds: found.map(buildEmbed) });
                // ซ่อน Embed เดิมเฉพาะเมื่อดึงข้อมูลได้ครบทุกลิงก์
                if (found.length === urls.length) {
                    setTimeout(() => message.suppressEmbeds(true)
                        .catch(error => console.log(`ซ่อน Embed ต้นฉบับไม่ได้: ${error.message}`)), 500);
                }
            } catch (error) {
                console.log(`ส่ง Social Embed ไม่สำเร็จ: ${error.message}`);
            }
            return;
        }
        console.log(`ไม่สามารถสร้าง Social Embed ได้: ${urls.join(', ')}`);
    }

    if (Object.hasOwn(REPLIES, message.content)) {
        await reply({ content: REPLIES[message.content] }).catch(console.error);
    }
});

// ===== SPAM BUTTON HANDLER =====
const busyLogs = new Set();

client.on('interactionCreate', async interaction => {
    if (!interaction.isButton()) return;

    const [prefix, action, guildId, targetId, extra] = interaction.customId.split(':');
    if (prefix !== 'virus' || !targetId || extra !== undefined || !['kickclear', 'clear', 'nothing'].includes(action)) return;

    const deny = content => interaction.reply({ content, flags: MessageFlags.Ephemeral });
    if (interaction.guildId !== guildId) return deny('❌ ปุ่มนี้ไม่ตรงกับเซิร์ฟเวอร์');
    if (interaction.message.author.id !== client.user.id || interaction.channelId !== LOG_CHANNEL_ID) {
        return deny('❌ ปุ่มนี้ใช้ได้เฉพาะข้อความแจ้งเตือนของบอทในห้อง Log');
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        return deny('⛔ ปุ่มนี้ใช้ได้เฉพาะแอดมินที่มีสิทธิ์ Administrator');
    }
    if (busyLogs.has(interaction.message.id)) return deny('รายการนี้กำลังดำเนินการหรือถูกจัดการไปแล้ว');
    busyLogs.add(interaction.message.id);

    const original = interaction.message.content || '🚨 Virus Log';
    // ตัดข้อความแจ้งเตือนเดิมแทน เพื่อให้ผลลัพธ์ไม่โดนตัดหาย
    const update = (text, components = []) => interaction.editReply({
        ...silent(`${limitText(original, 1948 - text.length)}\n\n${text}`),
        components
    });

    try {
        await interaction.deferUpdate();

        if (action === 'nothing') {
            return await update('🟦 **แอดมินเลือก Nothing**\nไม่ได้เตะสมาชิกและไม่ได้ลบข้อความย้อนหลัง');
        }

        const kicking = action === 'kickclear';
        const pending = kicking
            ? 'Kick and Clear: กำลังลบข้อความ @everyone ย้อนหลัง 1 ชั่วโมง และจะพยายามเตะสมาชิก'
            : 'Clear: กำลังลบข้อความ @everyone ย้อนหลัง 1 ชั่วโมง';
        await update(`⏳ **${pending}...**`, [spamButtons(guildId, targetId, true)]);

        const lines = [
            kicking ? '🛡️ **ผลการดำเนินการ: Kick and Clear**' : '🧹 **ผลการดำเนินการ: Clear**',
            `สมาชิกเป้าหมาย: <@${targetId}>`
        ];
        try {
            const result = await clearEveryone(interaction.guild, targetId, interaction.user.id);
            lines.push(
                `ห้องที่ค้นหา: ${result.channels} ห้อง`,
                `ข้อความที่ตรวจสอบ: ${result.checked} ข้อความ`,
                `ข้อความที่ตรงเงื่อนไข: ${result.found} ข้อความ`,
                `ลบสำเร็จ: ${result.deleted} ข้อความ`,
                `ลบไม่สำเร็จ: ${result.deleteFailures} ข้อความ`,
                `ส่ง Message Delete Log ไม่สำเร็จ: ${result.logFailures} รายการ`,
                `อ่านประวัติห้องไม่สำเร็จ: ${result.readFailures} ห้อง`
            );
        } catch (error) {
            console.error('Virus Clear Error:', error);
            lines.push('การค้นหา: ไม่สำเร็จ', `❌ สาเหตุที่ค้นหา/ลบไม่สำเร็จ: ${limitText(error.message, 300)}`);
        }
        if (kicking) lines.push(await kickMember(interaction.guild, targetId, interaction.user.tag));
        lines.push('หมายเหตุ: Log การลบข้อความจะบันทึกในรูปแบบเดียวกับการลบข้อความทั่วไป พร้อมระบุว่าบอทดำเนินการตามคำสั่งของแอดมิน');

        await update(lines.join('\n'));
    } catch (error) {
        console.error('Virus Button Error:', error);
        const failed = `❌ **ดำเนินการไม่สำเร็จ:** ${limitText(error.message, 300)}`;
        await (interaction.deferred ? update(failed) : deny(failed)).catch(console.error);
    } finally {
        busyLogs.delete(interaction.message.id);
    }
});

// ===== STATUS =====
const STATUSES = ['โฮกปิ๊บ!', 'ค่อกก!', 'โฮกกก!', 'ROAAR!', 'GRAAAAH!', 'GARRR!', 'กรือออ...', 'GRRRR...'];

function setRandomStatus() {
    const state = STATUSES[Math.floor(Math.random() * STATUSES.length)];
    client.user.setPresence({ activities: [{ name: 'custom', type: ActivityType.Custom, state }] });
}

client.once('clientReady', () => {
    console.log(`✅ บอท ${client.user.tag} ออนไลน์ (Render)`);
    setRandomStatus();
    setInterval(setRandomStatus, 17 * 24 * 60 * 60 * 1000);
});

// ===== ERRORS & LOGIN =====
client.on('error', error => console.error('❌ Discord Client Error:', error));
client.on('warn', warning => console.warn('⚠️ Discord Warning:', warning));
client.on('shardError', (error, shardId) => console.error(`❌ Discord Shard ${shardId} Error:`, error));
process.on('unhandledRejection', error => console.error('❌ Unhandled Promise Rejection:', error));
process.on('uncaughtException', error => console.error('❌ Uncaught Exception:', error));

if (!DISCORD_TOKEN) {
    console.error('❌ ไม่พบ DISCORD_TOKEN ใน Render Environment Variables');
    process.exit(1);
}

console.log('🔄 กำลัง Login เข้า Discord...');
client.login(DISCORD_TOKEN).catch(error => {
    // ออกจากโปรเซสให้ Render เปิดใหม่ (หน่วง 60 วินาที ไม่ให้ยิง Discord ถี่)
    console.error('❌ Login เข้า Discord ไม่สำเร็จ จะรีสตาร์ตใน 60 วินาที:', error);
    setTimeout(() => process.exit(1), 60_000);
});
