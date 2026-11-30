import { LinkError } from "./upg-protocol.js";

function timed(operation, message, timeout = 3000) {
    let timer;
    const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new LinkError(message)), timeout);
    });
    return Promise.race([operation, limit]).finally(() => clearTimeout(timer));
}

class InputQueue {
    chunks = [];
    pending;
    failure;

    push(chunk) {
        if (!chunk.length) return;
        if (this.pending) this.pending.resolve(chunk);
        else {
            this.chunks.push(chunk);
            if (this.chunks.length > 128) this.chunks.shift();
        }
    }

    end() {
        this.failure = new LinkError("升级设备已断开。");
        this.pending?.reject(this.failure);
    }

    read(ms) {
        if (this.chunks.length) return Promise.resolve(this.chunks.shift());
        if (this.failure) return Promise.reject(this.failure);
        return new Promise((resolve, reject) => {
            const finish = (callback) => (value) => {
                clearTimeout(timer);
                this.pending = undefined;
                callback(value);
            };
            const timer = setTimeout(() => this.pending.resolve(), Math.max(ms, 0));
            this.pending = { resolve: finish(resolve), reject: finish(reject) };
        });
    }
}

function usbInterface(device) {
    for (const iface of device.configuration.interfaces) {
        for (const alt of iface.alternates) {
            if (alt.interfaceClass !== 0xff) continue;
            const input = alt.endpoints.find((ep) => ep.direction === "in" && ep.type === "bulk" && ep.endpointNumber === 1);
            const output = alt.endpoints.find((ep) => ep.direction === "out" && ep.type === "bulk" && ep.endpointNumber === 1);
            if (input && output) return { iface, alt, input, output };
        }
    }
    throw new Error("USB 设备没有兼容的 ALL_IN_ONE Bulk 接口。");
}

export class BrowserLink {
    queue;
    closeConnection;
    put;
    device;

    constructor(kind, device, baud) {
        this.kind = kind;
        this.anchor = device;
        this.baud = baud;
    }

    static async choose(kind, baud) {
        const device = kind === "usb" ? await navigator.usb.requestDevice({
            filters: [{ vendorId: 0x2e3c, productId: 0x5741 }, { classCode: 0xff }]
        }) : await navigator.serial.requestPort();
        const link = new BrowserLink(kind, device, baud);
        await link.open(device);
        return link;
    }

    async open(device) {
        const queue = new InputQueue();
        this.queue = queue;
        this.device = device;
        try {
            if (this.kind === "usb") await this.openUsb(device, queue);
            else await this.openSerial(device, queue);
        } catch (error) {
            await this.close();
            throw error;
        }
    }

    async openUsb(device, queue) {
        this.closeConnection = () => device.opened ? device.close() : Promise.resolve();
        await timed(device.open(), "打开 USB 设备超时。");
        if (!device.configuration) {
            const configuration = device.configurations[0];
            if (!configuration) throw new Error("USB 设备没有可用的配置。");
            await timed(device.selectConfiguration(configuration.configurationValue), "选择 USB 配置失败。");
        }
        const { iface, alt, input, output } = usbInterface(device);
        await timed(device.claimInterface(iface.interfaceNumber), "USB 接口被占用，请关闭其他上位机。");
        if (iface.alternate.alternateSetting !== alt.alternateSetting) {
            await timed(device.selectAlternateInterface(iface.interfaceNumber, alt.alternateSetting), "选择 USB 接口失败。");
        }
        this.put = async (bytes) => {
            const result = await device.transferOut(output.endpointNumber, bytes);
            if (result.status !== "ok" || result.bytesWritten !== bytes.length) throw new LinkError("USB 未完整发送数据。");
        };
        this.pump(queue, async () => {
            const result = await device.transferIn(input.endpointNumber, input.packetSize || 64);
            if (result.status !== "ok" || !result.data) throw new LinkError("USB 读取失败。");
            return { value: new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength) };
        });
    }

    async openSerial(device, queue) {
        this.closeConnection = () => device.readable || device.writable ? device.close() : Promise.resolve();
        await timed(device.open({ baudRate: this.baud, dataBits: 8, stopBits: 1, parity: "none" }), "打开串口超时。");
        const reader = device.readable.getReader();
        const writer = device.writable.getWriter();
        this.put = (bytes) => writer.write(bytes);
        const drain = this.pump(queue, () => reader.read());
        this.closeConnection = async () => {
            try {
                await reader.cancel();
                await drain;
            } finally {
                reader.releaseLock();
                writer.releaseLock();
                await device.close();
            }
        };
    }

    async pump(queue, read) {
        try {
            while (this.queue === queue) {
                const { value, done } = await read();
                if (done) break;
                if (this.queue === queue) queue.push(value);
            }
        } catch {
            // The pending read below receives a link error if the device disappeared.
        } finally {
            queue.end();
        }
    }

    async write(bytes) {
        if (!this.put) throw new LinkError("当前没有可用的升级连接。");
        try { await timed(this.put(bytes), "发送升级数据超时。"); }
        catch (error) { throw new LinkError(error.message); }
    }

    read(ms) {
        if (!this.queue) return Promise.reject(new LinkError("当前没有可用的升级连接。"));
        return this.queue.read(ms);
    }

    async reopen() {
        await this.close();
        try {
            const original = this.anchor;
            if (this.kind === "usb") {
                const devices = (await navigator.usb.getDevices()).filter((device) => device === original ||
                    (original.serialNumber && device.serialNumber === original.serialNumber &&
                        device.vendorId === original.vendorId && device.productId === original.productId));
                if (devices.length !== 1) throw new LinkError("等待原 USB 设备重新枚举。");
                await this.open(devices[0]);
            } else {
                const ports = await navigator.serial.getPorts();
                let port = ports.find((candidate) => candidate === original);
                if (!port) {
                    const id = original.getInfo();
                    const matches = ports.filter((candidate) => {
                        const info = candidate.getInfo();
                        return id.usbVendorId && id.usbVendorId === info.usbVendorId && id.usbProductId === info.usbProductId;
                    });
                    if (matches.length !== 1) throw new LinkError("等待原串口重新枚举。");
                    [port] = matches;
                }
                await this.open(port);
            }
        } catch (error) {
            throw new LinkError(error.message);
        }
    }

    async close() {
        this.queue?.end();
        this.queue = undefined;
        this.put = undefined;
        const closeConnection = this.closeConnection;
        this.closeConnection = undefined;
        if (closeConnection) {
            try { await timed(closeConnection(), "关闭升级连接超时。", 1500); }
            catch { /* A reset may already have removed the port. */ }
        }
    }
}
