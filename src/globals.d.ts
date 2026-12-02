// File System Access API (Chrome/Edge); not yet in TypeScript's DOM lib.
interface Window {
  showDirectoryPicker?(options?: { mode?: 'read' | 'readwrite' }): Promise<FileSystemDirectoryHandle>;
}
