import { BrowserLink } from "./upg-transport.js";
import { UpgradeClient, decodeUpgrade, maxPackageBytes, version } from "./upg-protocol.js";

const ui = Object.fromEntries([...document.querySelectorAll("[data-upg]")].map((element) => [element.dataset.upg, element]));
let plan, device, client;
let busy = false, loading = false, selection = 0;

const modeName = (info) => info.mode === 1 ? (info.valid ? "App" : "App 无效") : "Boot";
const kind = () => ui.transport.value;
const baud = () => plan?.baudFromPackage ?? ui.baud.valueAsNumber;
const hasApi = () => window.isSecureContext && (kind() === "usb" ? "usb" in navigator : "serial" in navigator);
const validBaud = () => kind() === "usb" || Number.isInteger(baud()) && baud() >= 1200 && baud() <= 2000000;
const sameConfig = () => client && client.link.kind === kind() && (kind() === "usb" || client.link.baud === baud());

function compatibility() {
    if (!device || !plan || !sameConfig()) return "";
    const app = plan.components.at(-1);
    const canSelect = plan.selected && device.mode === 0;
    if (!plan.components.every(({ meta }) => device.product === meta.product &&
        device.hardware >= meta.minimum && device.hardware <= meta.maximum && device.boot >= meta.boot) ||
        (!canSelect && device.target !== app.meta.target)) return "设备产品、目标、硬件或 Boot 版本与升级包不匹配。";
    return "";
}

function controls() {
    ui.file.disabled = busy;
    ui.transport.disabled = busy || Boolean(client);
    ui.baud.disabled = busy || kind() === "usb" || Boolean(plan?.baudFromPackage) || Boolean(client);
    ui.connect.disabled = busy || (!client && (!hasApi() || !validBaud()));
    ui.connect.textContent = client ? "断开设备" : "连接设备";
    ui.start.disabled = busy || loading || !device || !plan || !sameConfig() || Boolean(compatibility());
    ui.device.textContent = device ? [
        device.name,
        "Boot " + version(device.boot),
        device.valid ? "App " + version(device.app) : "App 未安装",
        "模式 " + modeName(device),
        "产品 " + device.product,
        "目标 " + device.target,
        "硬件 " + device.hardware
    ].filter(Boolean).join(" · ") : "尚未连接设备";
}

function status(text) { ui.status.textContent = text; }

function readyMessage() {
    if (!hasApi()) return "此连接方式需要支持相应 USB API 的桌面 Chrome 或 Edge。";
    if (client && !sameConfig()) return "升级包的握手速率不同，请断开后重新连接。";
    const problem = compatibility();
    if (problem) return problem;
    if (device) {
        return plan ? "兼容性检查通过，可以确认升级。" : "已读取设备信息。选择升级包后可升级。";
    }
    return "请选择升级包并连接设备。";
}

ui.file.addEventListener("change", async () => {
    const id = ++selection;
    plan = undefined;
    ui.progress.value = 0;
    const [file] = ui.file.files;
    if (!file) {
        loading = false;
        ui.pack.textContent = "尚未选择升级包";
        status(readyMessage());
        controls();
        return;
    }

    loading = true;
    ui.pack.textContent = "正在校验升级包…";
    controls();
    try {
        if (!/\.(?:hiker|upgb?)$/i.test(file.name) || !file.size || file.size > maxPackageBytes) {
            throw new Error("请选择不超过 64 MiB 的 .HIKER、.upg 或 .upgb 文件。");
        }
        const buffer = await file.arrayBuffer();
        const bundle = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength)).join(",") === "85,80,66,49";
        if (bundle !== /\.upgb$/i.test(file.name)) throw new Error("升级包类型与扩展名不匹配。");
        const decoded = await decodeUpgrade(buffer);
        if (id !== selection) return;
        plan = { ...decoded, filename: file.name, baudFromPackage: bundle ? decoded.baud : undefined };
        const app = plan.components.at(-1).meta;
        ui.pack.textContent = plan.components.length + " 项 · 产品 " + app.product + " · App " + version(app.version);
        status(readyMessage());
    } catch (error) {
        if (id !== selection) return;
        ui.pack.textContent = "升级包检查未通过";
        status(error.message);
    } finally {
        if (id === selection) {
            loading = false;
            controls();
        }
    }
});

async function disconnect() {
    await client?.link.close();
    client = undefined;
    device = undefined;
}

ui.connect.addEventListener("click", async () => {
    busy = true;
    controls();
    try {
        if (client) {
            await disconnect();
            status(readyMessage());
        } else {
            status("请选择要连接的升级设备…");
            const link = await BrowserLink.choose(kind(), baud());
            client = new UpgradeClient(link);
            device = await client.info();
            await client.capabilities();
            status(readyMessage());
        }
    } catch (error) {
        await disconnect();
        status(error.name === "NotFoundError" ? "已取消设备选择。" : "连接失败：" + error.message);
    } finally {
        busy = false;
        controls();
    }
});

ui.start.addEventListener("click", () => {
    const app = plan.components.at(-1).meta;
    ui.confirmText.textContent = "将 " + plan.filename + " 写入产品 " + device.product +
        "（硬件 " + device.hardware + "），目标 App " + version(app.version) + "。";
    ui.confirm.showModal();
});

ui.confirm.addEventListener("close", async () => {
    if (ui.confirm.returnValue !== "start") return;
    ui.confirm.returnValue = "";
    busy = true;
    ui.progress.value = 0;
    controls();
    try {
        device = await client.update(plan, device, (message, progress) => {
            status(message);
            ui.progress.value = progress;
        });
    } catch (error) {
        status("升级未完成：" + error.message);
        await disconnect();
    } finally {
        busy = false;
        controls();
    }
});

ui.transport.addEventListener("change", () => { status(readyMessage()); controls(); });
ui.baud.addEventListener("input", controls);
status(readyMessage());
controls();
