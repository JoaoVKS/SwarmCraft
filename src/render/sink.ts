/** Where offline output goes. Paths use '/' and may contain subfolders. */
export interface OutputSink {
  readonly name: string;
  write(path: string, data: Blob | Uint8Array | string): Promise<void>;
}

const toBlob = (data: Blob | Uint8Array | string) =>
  data instanceof Blob ? data : new Blob([data as BlobPart]);

/** A folder the user picked (File System Access API, Chrome/Edge), or OPFS. */
export function directorySink(root: FileSystemDirectoryHandle): OutputSink {
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  const dirFor = (parts: string[]) => {
    const key = parts.join('/');
    let p = dirs.get(key);
    if (!p) {
      p = parts.reduce<Promise<FileSystemDirectoryHandle>>(
        (acc, part) => acc.then((d) => d.getDirectoryHandle(part, { create: true })),
        Promise.resolve(root),
      );
      dirs.set(key, p);
    }
    return p;
  };
  return {
    name: root.name,
    async write(path, data) {
      const parts = path.split('/');
      const file = parts.pop()!;
      const dir = await dirFor(parts);
      const stream = await (await dir.getFileHandle(file, { create: true })).createWritable();
      await stream.write(toBlob(data));
      await stream.close();
    },
  };
}

/**
 * Dev only: writes into <project>/exports/<folder>/ through the Vite dev
 * server (see vite.config.ts). Works in browsers without a folder picker.
 */
export function devServerSink(folder: string): OutputSink {
  return {
    name: `exports/${folder}`,
    async write(path, data) {
      const res = await fetch(`/__export?path=${encodeURIComponent(`${folder}/${path}`)}`, {
        method: 'POST',
        body: toBlob(data),
      });
      if (!res.ok) throw new Error(`Dev export of ${path} failed: ${res.status} ${await res.text()}`);
    },
  };
}
