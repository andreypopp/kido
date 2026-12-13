export function band() {
  const element = document.createElement("section");
  element.className = "ko-band ko-band-tint-none ko-band-bar-none ko-band-width-pane";
  const content = document.createElement("div");
  content.className = "ko-band-content";
  element.append(content);
  return { element, content };
}

export function textButton(kind: "rest" | "main", label?: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `ko-text-button ko-text-button-${kind}`;
  if (label !== undefined) button.setAttribute("aria-label", label);
  return button;
}
