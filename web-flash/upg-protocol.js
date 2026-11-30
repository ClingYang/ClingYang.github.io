const commands = {
    info: 1, capabilities: 2, enterBoot: 0x10, begin: 0x20, write: 0x21,
    status: 0x22, finish: 0x23, activate: 0x24, select: 0x40
};
const state = { receiving: 2, ready: 4, failed: 6 };
const errors = [
    "OK", "UNSUPPORTED_COMMAND", "UNSUPPORTED_VERSION", "INVALID_PARAMETER", "INVALID_STATE", "BUSY",
    "NOT_ALLOWED", "PRODUCT_MISMATCH", "HARDWARE_MISMATCH", "TARGET_MISMATCH", "BOOT_VERSION_TOO_LOW",
    "IMAGE_TOO_LARGE", "INVALID_SESSION", "OFFSET_MISMATCH", "FLASH_ERASE_FAILED", "FLASH_WRITE_FAILED",
    "IMAGE_INCOMPLETE", "IMAGE_CRC_FAILED", "IMAGE_INVALID", "INTERNAL_ERROR"
];
const magic = new TextEncoder().encode("UPG1");
const empty = new Uint8Array();
const rates = [115200, 460800, 921600, 1000000, 2000000];
export const maxPackageBytes = 64 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const prefix = (bytes, text) => bytes.length >= text.length &&
    Array.from(text).every((ch, i) => bytes[i] === ch.charCodeAt(0));

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    return value;
});
export function crc32(bytes) {
    let sum = 0xffffffff;
    for (const byte of bytes) sum = (sum >>> 8) ^ crcTable[(sum ^ byte) & 255];
    return (sum ^ 0xffffffff) >>> 0;
}

function ensure(ok, message) {
    if (!ok) throw new Error(message);
}

export function version(value) {
    return [value >>> 24, (value >>> 16) & 255, value & 65535].join(".");
}

function readUpk(bytes) {
    ensure(bytes.length > 52 && prefix(bytes, "UPK1"), "文件不是有效的 UPK1 升级包。");
    const header = bytes.subarray(4, 52);
    const data = view(header);
    const meta = {
        product: data.getUint32(4, true), target: data.getUint32(8, true),
        minimum: data.getUint32(12, true), maximum: data.getUint32(16, true),
        version: data.getUint32(20, true), boot: data.getUint32(24, true),
        size: data.getUint32(28, true), crc: data.getUint32(32, true)
    };
    ensure(data.getUint16(0, true) === 1 && data.getUint16(2, true) === 48 &&
        meta.minimum <= meta.maximum && !header.subarray(36).some(Boolean), "升级描述无效。");
    const image = bytes.subarray(52);
    ensure(image.length === meta.size && crc32(image) === meta.crc, "固件长度或 CRC32 校验失败。");
    return { meta, header, image };
}

function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value && typeof value === "object") {
        return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
    }
    return JSON.stringify(value);
}

const int = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

export async function decodeUpgrade(buffer) {
    const bytes = new Uint8Array(buffer);
    ensure(bytes.length <= maxPackageBytes, "升级包超过 64 MiB。");
    if (!prefix(bytes, "UPB1")) {
        return { baud: 115200, selected: false, components: [{ role: "app", postMode: 1, ...readUpk(bytes) }] };
    }

    ensure(bytes.length >= 10, "UPB1 描述不完整。");
    const jsonSize = view(bytes).getUint32(4, true);
    ensure(int(jsonSize, 2, 65536) && jsonSize <= bytes.length - 8, "UPB1 描述长度无效。");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(8, 8 + jsonSize));
    const manifest = JSON.parse(text);
    ensure(manifest && manifest.schema === 1 && canonical(manifest) === text, "UPB1 描述格式无效。");
    const selected = manifest.protocol === "upg1-select-resource-v1";
    ensure(selected || manifest.protocol === "upg1", "不支持此资源协议。");
    const { components: entries, bootstrap_baud: baud, baud_rates: transferRates, product_id: product } = manifest;
    ensure(Array.isArray(entries) && int(entries.length, 1, 8) && (selected || entries.length === 1) &&
        int(product, 0, 0xffffffff) && rates.includes(baud) && Array.isArray(transferRates) &&
        transferRates.every((rate) => rates.includes(rate)) && new Set(transferRates).size === transferRates.length,
    "UPB1 升级参数无效。");

    let offset = 8 + jsonSize;
    const components = [];
    for (const [index, item] of entries.entries()) {
        ensure(item && typeof item.role === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(item.role) &&
            int(item.selector, 0, 255) && int(item.file_size, 53, bytes.length - offset) &&
            typeof item.sha256 === "string" && /^[0-9a-f]{64}$/.test(item.sha256),
        "UPB1 资源描述无效。");
        const app = item.role === "app";
        ensure(app === (index === entries.length - 1) && item.post_mode === (app ? "app" : "boot"),
            "UPB1 资源必须先于 App 安装。");
        const part = bytes.subarray(offset, offset + item.file_size);
        offset += item.file_size;
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", part));
        const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
        ensure(hash === item.sha256, "UPB1 资源 SHA-256 校验失败。");
        const decoded = readUpk(part);
        ensure(decoded.meta.product === product && decoded.meta.target === item.target_id &&
            !components.some((previous) => previous.role === item.role || previous.selector === item.selector ||
                previous.meta.target === item.target_id), "UPB1 目标、资源名或选择器不匹配。");
        components.push({ role: item.role, selector: item.selector, postMode: app ? 1 : 0, ...decoded });
    }

    ensure(offset === bytes.length &&
        Math.max(...components.map((part) => part.meta.minimum)) <= Math.min(...components.map((part) => part.meta.maximum)),
    "UPB1 包存在多余数据，或资源硬件版本范围不一致。");
    return { baud, selected, components };
}

function encode(command, sequence, session, payload) {
    const bytes = new Uint8Array(24 + payload.length);
    bytes.set(magic);
    const data = view(bytes);
    data.setUint8(4, 1);
    data.setUint8(5, 1);
    data.setUint16(6, command, true);
    data.setUint32(8, sequence, true);
    data.setUint32(12, session, true);
    data.setUint16(16, payload.length, true);
    bytes.set(payload, 20);
    data.setUint32(bytes.length - 4, crc32(bytes.subarray(0, -4)), true);
    return bytes;
}

class Decoder {
    buffer = empty;
    feed(chunk) {
        const bytes = new Uint8Array(this.buffer.length + chunk.length);
        bytes.set(this.buffer);
        bytes.set(chunk, this.buffer.length);
        const answers = [];
        let index = 0;
        while (index + 4 <= bytes.length) {
            if (!magic.every((byte, i) => bytes[index + i] === byte)) { index++; continue; }
            if (index + 20 > bytes.length) break;
            const data = view(bytes.subarray(index));
            const size = data.getUint16(16, true);
            if (size > 1024) { index++; continue; }
            if (index + size + 24 > bytes.length) break;
            const crcEnd = index + 20 + size;
            if (data.getUint32(20 + size, true) !== crc32(bytes.subarray(index, crcEnd))) { index++; continue; }
            if (data.getUint8(4) === 1 && data.getUint8(5) === 2 && data.getUint16(18, true) === 0) {
                answers.push({ command: data.getUint16(6, true), sequence: data.getUint32(8, true),
                    session: data.getUint32(12, true), payload: bytes.subarray(index + 20, crcEnd) });
            }
            index += 24 + size;
        }
        this.buffer = bytes.slice(index);
        return answers;
    }
}

export class LinkError extends Error {}

function deviceError(code) {
    return new Error("设备回复 " + (errors[code] ?? "DEVICE_ERROR_" + code) + "。");
}

function sameDevice(actual, original) {
    ensure(actual.product === original.product && actual.hardware === original.hardware && actual.serial === original.serial,
        "重连设备身份发生变化，升级已停止。");
}

function checkTarget(info, meta, target = true) {
    ensure(info.product === meta.product && (!target || info.target === meta.target), "升级包与设备产品或固件目标不匹配。");
    ensure(info.hardware >= meta.minimum && info.hardware <= meta.maximum, "升级包不支持此硬件版本。");
    ensure(info.boot >= meta.boot, "设备 Boot 版本低于升级包的要求。");
}

export class UpgradeClient {
    timeout = 2000;
    #sequence = crypto.getRandomValues(new Uint32Array(1))[0];
    #decoder = new Decoder();

    constructor(link) { this.link = link; }

    async exchange(command, payload = empty, session = 0, retries = 3) {
        this.#sequence = (this.#sequence + 1) >>> 0;
        const sequence = this.#sequence;
        const request = encode(command, sequence, session, payload);
        for (let attempt = 0; attempt <= retries; attempt++) {
            await this.link.write(request);
            const deadline = performance.now() + this.timeout;
            while (deadline > performance.now()) {
                const chunk = await this.link.read(Math.ceil(deadline - performance.now()));
                if (!chunk) break;
                const frame = this.#decoder.feed(chunk).find((item) => item.command === command && item.sequence === sequence);
                if (!frame) continue;
                ensure(frame.payload.length >= 4 && view(frame.payload).getUint16(2, true) === 0, "设备回复前缀无效。");
                const code = view(frame.payload).getUint16(0, true);
                if (code) throw deviceError(code);
                ensure(command === commands.begin || command === commands.status || session === frame.session, "回复的会话编号不匹配。");
                return { session: frame.session, payload: frame.payload.subarray(4) };
            }
            this.#decoder.buffer = empty;
        }
        throw new LinkError("设备回复超时（0x" + command.toString(16) + "）。");
    }

    async info(retries) {
        const { payload } = await this.exchange(commands.info, empty, 0, retries);
        const data = view(payload);
        const fields = new Map();
        let offset = 0;
        while (offset < payload.length) {
            ensure(offset + 4 <= payload.length, "设备身份数据不完整。");
            const tag = data.getUint16(offset, true);
            const length = data.getUint16(offset + 2, true);
            offset += 4;
            ensure(!fields.has(tag) && offset + length <= payload.length, "设备身份数据重复或不完整。");
            fields.set(tag, payload.subarray(offset, offset + length));
            offset += length;
        }
        const field = (tag, length) => {
            const value = fields.get(tag);
            ensure(value?.length === length, "设备身份数据缺少字段 0x" + tag.toString(16) + "。");
            return value;
        };
        const uint = (tag) => view(field(tag, 4)).getUint32(0, true);
        const serial = fields.get(3);
        const mode = field(8, 1)[0], valid = field(9, 1)[0];
        ensure(serial && int(serial.length, 1, 32) && serial.every((byte) => byte >= 0x21 && byte <= 0x7e) &&
            mode <= 1 && valid <= 1, "设备身份或启动模式无效。");
        const label = fields.get(0x000a);
        const name = label && label.length <= 64
            ? new TextDecoder().decode(label).replace(/[\x00-\x1f\x7f]/g, "").trim() : "";
        return { product: uint(1), hardware: uint(2), serial: new TextDecoder().decode(serial),
            target: uint(5), app: uint(6), boot: uint(7), mode, valid: Boolean(valid), name };
    }

    async capabilities() {
        const { payload } = await this.exchange(commands.capabilities);
        ensure(payload.length === 36, "设备能力数据长度无效。");
        const data = view(payload);
        const maxPayload = data.getUint16(0, true), chunk = data.getUint16(2, true);
        const align = data.getUint16(32, true);
        const cap = { chunk, capacity: data.getUint32(4, true), flags: data.getUint32(8, true),
            response: data.getUint32(16, true), prepare: data.getUint32(20, true),
            verify: data.getUint32(24, true), activate: data.getUint32(28, true) };
        ensure(data.getUint16(34, true) === 0 && int(maxPayload, 128, 1024) && int(chunk, 1, maxPayload - 4) &&
            align && !(align & (align - 1)) && chunk % align === 0 && cap.capacity && cap.capacity % align === 0 &&
            cap.response && cap.prepare && cap.verify && cap.activate, "设备报告了无效的升级参数。");
        this.timeout = Math.min(cap.response, 10000);
        return cap;
    }

    async status(session = 0, retries = 3) {
        const reply = await this.exchange(commands.status, empty, session, retries);
        const payload = reply.payload, data = view(payload);
        ensure(payload.length === 16 && payload[0] <= state.failed && !payload.subarray(1, 4).some(Boolean) &&
            data.getUint16(14, true) === 0 && (!session || reply.session === session), "设备状态回复无效。");
        return { session: reply.session, state: payload[0], offset: data.getUint32(4, true),
            size: data.getUint32(8, true), error: data.getUint16(12, true) };
    }

    async waitState(session, desired, timeout) {
        const deadline = performance.now() + timeout;
        while (performance.now() < deadline) {
            const result = await this.status(session);
            if (result.state === state.failed) throw deviceError(result.error);
            if (result.state === desired) return result;
            await sleep(70);
        }
        throw new LinkError("设备阶段等待超时。");
    }

    async waitMode(original, mode, timeout, part, select = false) {
        const deadline = performance.now() + timeout;
        let reconnect = false;
        while (performance.now() < deadline) {
            await sleep(180);
            try {
                if (reconnect) {
                    await this.link.reopen();
                    this.#decoder = new Decoder();
                }
                const info = await this.info(0);
                sameDevice(info, original);
                reconnect = false;
                if (info.mode !== mode) continue;
                if (!part) return info;
                if (select && (await this.status(0, 0)).session) continue;
                const result = select ? await this.select(part.selector, original) : info;
                checkTarget(result, part.meta);
                if (result.valid && result.app === part.meta.version) return result;
            } catch (error) {
                if (!(error instanceof LinkError)) throw error;
                reconnect = true;
            }
        }
        throw new LinkError(part ? "设备回连后未确认新版本。请重新连接查询设备。" : "未能从同一设备重新连接到 Boot。");
    }

    async select(selector, original) {
        const status = await this.status();
        ensure(!status.session, "设备存在活动升级会话。请先在原上位机中处理，再重试。");
        const { payload } = await this.exchange(commands.select, Uint8Array.of(selector));
        ensure(payload.length === 4 && payload[0] === selector && !payload.subarray(1).some(Boolean), "资源选择回复无效。");
        const result = await this.info();
        sameDevice(result, original);
        ensure(result.mode === 0, "选择资源后设备未处于 Boot 模式。");
        return result;
    }

    async preparePart(plan, part, original, current) {
        const info = plan.selected ? await this.select(part.selector, original) : current;
        checkTarget(info, part.meta);
        const cap = await this.capabilities();
        ensure((cap.flags & 2) !== 0 && part.meta.size <= cap.capacity, "设备不能接收该镜像，或镜像超过资源容量。");
        ensure(!(await this.status()).session, "设备存在活动升级会话。请先在原上位机中处理，再重试。");
        return cap;
    }

    async update(plan, original, report) {
        let current = await this.info();
        sameDevice(current, original);
        for (const part of plan.components) checkTarget(current, part.meta, false);
        const app = plan.components.at(-1);
        if (!plan.selected || current.mode === 1) checkTarget(current, app.meta);
        ensure(!(await this.status()).session, "设备存在活动升级会话。请先在原上位机中处理，再重试。");

        if (current.mode === 1) {
            report("正在进入 Boot，等待设备重连…", 0);
            await this.resetCommand(commands.enterBoot);
            current = await this.waitMode(original, 0, 15000);
        }

        // Preflight all package components before BEGIN can invalidate an installed image.
        report("正在检查产品、硬件、Boot 和分区容量…", 0);
        for (const part of plan.components) await this.preparePart(plan, part, original, current);
        const total = plan.components.reduce((sum, part) => sum + part.meta.size, 0);
        let written = 0;
        for (const part of plan.components) {
            const cap = await this.preparePart(plan, part, original, current);
            current = await this.installPart(part, plan.selected, original, cap, (message, offset) =>
                report(message, Math.min(99, Math.floor((written + offset) / total * 100))));
            written += part.meta.size;
        }
        report("升级完成，已确认 App 版本 " + version(current.app) + "。", 100);
        return current;
    }

    async resetCommand(command, session = 0) {
        try { await this.exchange(command, empty, session, 0); }
        catch (error) { if (!(error instanceof LinkError)) throw error; }
    }

    async installPart(part, select, original, cap, report) {
        report("准备写入 " + part.role + "…", 0);
        const start = await this.exchange(commands.begin, part.header);
        ensure(start.session && start.payload.length === 4 && start.payload[0] <= state.failed &&
            !start.payload.subarray(1).some(Boolean), "设备未返回有效的升级会话。");
        const session = start.session;
        const ready = await this.waitState(session, state.receiving, cap.prepare);
        ensure(ready.offset === 0 && ready.size === part.meta.size, "设备返回的初始写入位置或长度不匹配。");

        let offset = 0;
        while (offset < part.image.length) {
            const block = part.image.subarray(offset, offset + cap.chunk);
            const payload = new Uint8Array(4 + block.length);
            view(payload).setUint32(0, offset, true);
            payload.set(block, 4);
            const reply = await this.exchange(commands.write, payload, session);
            offset += block.length;
            ensure(reply.payload.length === 4 && view(reply.payload).getUint32(0, true) === offset, "设备确认的写入偏移不匹配。");
            report("正在写入 " + part.role + "…", offset);
        }
        report("正在校验与激活 " + part.role + "…", offset);
        await this.exchange(commands.finish, empty, session);
        await this.waitState(session, state.ready, cap.verify);
        await this.resetCommand(commands.activate, session);
        return this.waitMode(original, part.postMode, cap.activate, part, select && part.postMode === 0);
    }
}
