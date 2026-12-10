import { createFile, MP4BoxBuffer } from 'mp4box';

/** The DRM system IDs in `cenc` init data (one or more PSSH boxes), as UUIDs. The rest of the boxes is not kept. */
export function psshSystemIds(initData: Uint8Array): string[] {
  try {
    const file = createFile();
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(new Uint8Array(initData).buffer, 0));
    file.flush();
    return file.boxes.flatMap((box) => {
      const id = box.type === 'pssh' ? (box as unknown as { system_id?: string }).system_id : undefined;
      return id && /^[0-9a-f]{32}$/i.test(id) ? [id.toLowerCase().replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')] : [];
    });
  } catch {
    return [];
  }
}
