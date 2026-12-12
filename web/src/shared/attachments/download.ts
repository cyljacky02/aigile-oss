import { store, TOKEN_KEY, workspaceHeaders } from '../auth/store';

export class AttachmentDownloadError extends Error {
  readonly status: number;

  constructor(status: number) {
    super('download failed');
    this.status = status;
  }
}

export async function downloadAttachment(url: string, name: string) {
  const token = store.get(TOKEN_KEY);
  const response = await fetch(url, {
    headers: { ...workspaceHeaders(), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!response.ok) throw new AttachmentDownloadError(response.status);
  const objectUrl = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}
