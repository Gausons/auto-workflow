export function attachmentError(files: { size: number }[]): string {
  const mb = 1024 * 1024;
  if (files.length > 10 || files.some(file => file.size > 5 * mb) || files.reduce((sum, file) => sum + file.size, 0) > 10 * mb) {
    return '最多 10 个附件，单个不超过 5 MB，总计不超过 10 MB';
  }
  return '';
}

export function encodeFile(file: File): Promise<{ name: string; data: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取 ${file.name}`));
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).split(',')[1] || '' });
    reader.readAsDataURL(file);
  });
}
