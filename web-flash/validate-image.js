const partitionTableOffset = 0x8000;
const partitionEntryLength = 32;
const esp32s3 = 9;

export const maxImageBytes = 16 * 1024 * 1024;

function isEsp32s3Image(view, offset, limit) {
    if (offset + 24 > limit || view.getUint8(offset) !== 0xe9) return false;
    const segments = view.getUint8(offset + 1);
    if (segments < 1 || segments > 16 || view.getUint16(offset + 12, true) !== esp32s3) return false;

    let cursor = offset + 24;
    for (let index = 0; index < segments; index++) {
        if (cursor + 8 > limit) return false;
        cursor += 8 + view.getUint32(cursor + 4, true);
        if (cursor > limit) return false;
    }

    // The checksum ends on a 16-byte boundary, before the optional SHA-256 field.
    const end = offset + Math.ceil((cursor - offset + 1) / 16) * 16;
    const hashLength = view.getUint8(offset + 23) === 1 ? 32 : 0;
    return end + hashLength <= limit;
}

export function validateImage(buffer) {
    const view = new DataView(buffer);
    if (view.byteLength > maxImageBytes) return "镜像超过 16 MiB。";
    if (!isEsp32s3Image(view, 0, Math.min(view.byteLength, partitionTableOffset))) {
        return "文件开头没有完整的 ESP32-S3 引导镜像。";
    }
    if (view.byteLength < partitionTableOffset + partitionEntryLength ||
        view.getUint16(partitionTableOffset, true) !== 0x50aa) {
        return "未找到 0x8000 处的分区表。请用 merge-bin 生成合并镜像。";
    }

    const tableEnd = Math.min(view.byteLength, partitionTableOffset + 0xc00);
    for (let offset = partitionTableOffset; offset + partitionEntryLength <= tableEnd; offset += partitionEntryLength) {
        if (view.getUint16(offset, true) !== 0x50aa) break;
        const type = view.getUint8(offset + 2);
        const subtype = view.getUint8(offset + 3);
        if (type !== 0 || (subtype !== 0 && subtype !== 0x10)) continue;
        const address = view.getUint32(offset + 4, true);
        const size = view.getUint32(offset + 8, true);
        if (address < 0x10000 || address % 0x10000 !== 0) continue;
        if (isEsp32s3Image(view, address, Math.min(view.byteLength, address + size))) return "";
    }
    return "镜像中没有完整的 ESP32-S3 factory 或 OTA 0 应用。";
}
