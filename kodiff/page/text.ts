export function deliveryTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}
export function inline(text: string): { type: "text" | "code"; text: string }[] {
  return text.split(/(`[^`\n]+`)/g).map(part => part.startsWith("`") && part.endsWith("`") && part.length > 2
    ? { type: "code", text: part.slice(1, -1) } : { type: "text", text: part });
}

export function directoryLabel(directory: string, home: string): string {
  return directory === home ? "~" : directory.startsWith(home + "/") ? "~" + directory.slice(home.length) : directory;
}
