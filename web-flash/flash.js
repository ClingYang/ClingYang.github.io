import { maxImageBytes, validateImage } from "./validate-image.js";

const status = document.querySelector("#flasher-status");
const fileInput = document.querySelector("#local-image");
const fileStatus = document.querySelector("#local-status");
const demoInstaller = document.querySelector("#demo-installer");
const localInstaller = document.querySelector("#local-installer");
const demoButton = demoInstaller.querySelector("button");
const localButton = localInstaller.querySelector("button");

let installerReady = false;
let selection = 0;
let localImage;

function setFileStatus(message, error = false) {
    fileStatus.textContent = message;
    fileStatus.dataset.error = String(error);
}

function updateButtons() {
    demoButton.disabled = !installerReady;
    localButton.disabled = !installerReady || !localImage;
}

function releasePreviousImage() {
    if (!localImage) return;
    const { fileUrl, manifestUrl } = localImage;
    const dispose = () => {
        URL.revokeObjectURL(fileUrl);
        URL.revokeObjectURL(manifestUrl);
    };
    const dialog = Array.from(document.querySelectorAll("ewt-install-dialog"))
        .find((item) => item.manifestPath === manifestUrl);
    if (dialog) dialog.addEventListener("closed", dispose, { once: true });
    else dispose();
    localImage = undefined;
    localInstaller.removeAttribute("manifest");
}

fileInput.addEventListener("change", async () => {
    const thisSelection = ++selection;
    releasePreviousImage();
    updateButtons();
    const [file] = fileInput.files;
    if (!file) {
        setFileStatus("请选择包含引导程序、分区表和应用的合并镜像。");
        return;
    }
    if (!/\.bin$/i.test(file.name) || !file.size || file.size > maxImageBytes) {
        setFileStatus("请选择不超过 16 MiB 的非空 .bin 文件。", true);
        return;
    }
    setFileStatus("正在检查镜像结构…");
    try {
        const buffer = await file.arrayBuffer();
        if (thisSelection !== selection) return;
        const problem = validateImage(buffer);
        if (problem) {
            setFileStatus(problem, true);
            return;
        }
        const fileUrl = URL.createObjectURL(file);
        const manifest = {
            name: file.name,
            version: "",
            new_install_prompt_erase: true,
            new_install_improv_wait_time: 0,
            builds: [{ chipFamily: "ESP32-S3", parts: [{ path: fileUrl, offset: 0 }] }]
        };
        const manifestUrl = URL.createObjectURL(new Blob([JSON.stringify(manifest)], { type: "application/json" }));
        localImage = { fileUrl, manifestUrl };
        localInstaller.setAttribute("manifest", manifestUrl);
        setFileStatus("已识别合并镜像，写入地址 0x0 · " + Math.ceil(file.size / 1024) + " KiB");
        updateButtons();
    } catch {
        if (thisSelection === selection) setFileStatus("无法读取此文件，请重新选择。", true);
    }
});

async function loadInstaller() {
    if (!window.isSecureContext) {
        status.textContent = "网页烧录需要 HTTPS 或本地地址";
        return;
    }
    if (!("serial" in navigator)) {
        status.textContent = "请用桌面 Chrome 或 Edge 烧录";
        return;
    }
    try {
        await import("./vendor/esp-web-tools/install-button.js");
        installerReady = demoInstaller.hasAttribute("install-supported");
        status.textContent = installerReady ? "浏览器支持 USB 串口" : "此浏览器无法打开串口";
        updateButtons();
    } catch {
        status.textContent = "烧录组件加载失败，请刷新重试";
    }
}

loadInstaller();
