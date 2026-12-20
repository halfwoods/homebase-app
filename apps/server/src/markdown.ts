import * as Y from "yjs";
import { BODY_FIELD } from "./body.js";

export interface MarkdownLinks {
  // The address a card or internal link should point at, or null if the page isn't available.
  page: (pageId: string) => { title: string; href: string } | null;
  file: (url: string) => string;
}

function escapeInline(text: string): string {
  return text.replace(/([\\`*_[\]])/g, "\\$1");
}

function inline(node: Y.XmlElement | Y.XmlFragment, links: MarkdownLinks): string {
  const parts: string[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta() as { insert?: unknown; attributes?: { bold?: unknown; italic?: unknown; strike?: unknown; code?: unknown; link?: { href?: string } } }[]) {
        if (typeof op.insert !== "string") continue;
        let text = op.attributes?.code ? `\`${op.insert}\`` : escapeInline(op.insert);
        if (op.attributes?.bold) text = `**${text}**`;
        if (op.attributes?.italic) text = `*${text}*`;
        if (op.attributes?.strike) text = `~~${text}~~`;
        const href = op.attributes?.link?.href;
        if (href) {
          const own = /^\/p\/([\w-]+)$/.exec(href)?.[1];
          text = `[${text}](${own ? (links.page(own)?.href ?? href) : href})`;
        }
        parts.push(text);
      }
    } else if (child instanceof Y.XmlElement && child.nodeName === "hardBreak") parts.push("  \n");
    else if (child instanceof Y.XmlElement) parts.push(inline(child, links));
  }
  return parts.join("");
}

const plain = (node: Y.XmlElement) => node.toArray().map((child) => (child instanceof Y.XmlText ? child.toString().replace(/<[^>]+>/g, "") : "")).join("");

function indent(text: string, by: string): string {
  return text
    .split("\n")
    .map((line, index) => (index === 0 || line === "" ? line : by + line))
    .join("\n");
}

function table(node: Y.XmlElement, links: MarkdownLinks): string {
  const rows = (node.toArray() as Y.XmlElement[]).map((row) => (row.toArray() as Y.XmlElement[]).map((cell) => blocks(cell, links).replace(/\n+/g, " ").replace(/\|/g, "\\|").trim()));
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
  return [line(rows[0]!), line(Array.from({ length: width }, () => "---")), ...rows.slice(1).map(line)].join("\n");
}

function block(node: Y.XmlElement, links: MarkdownLinks): string {
  switch (node.nodeName) {
    case "paragraph":
      return inline(node, links);
    case "heading":
      return `${"#".repeat(Math.min(Number(node.getAttribute("level") ?? 1), 6))} ${inline(node, links)}`;
    case "bulletList":
    case "orderedList":
    case "taskList":
      return (node.toArray() as Y.XmlElement[])
        .map((item, index) => {
          const checked = item.getAttribute("checked") as unknown;
          const marker = node.nodeName === "orderedList" ? `${index + 1}. ` : node.nodeName === "taskList" ? `- [${checked === true || checked === "true" ? "x" : " "}] ` : "- ";
          return marker + indent(blocks(item, links), " ".repeat(marker.length));
        })
        .join("\n");
    case "blockquote":
      return blocks(node, links)
        .split("\n")
        .map((line) => (line ? `> ${line}` : ">"))
        .join("\n");
    case "codeBlock":
      return `\`\`\`${String(node.getAttribute("language") ?? "")}\n${plain(node)}\n\`\`\``;
    case "horizontalRule":
      return "---";
    case "table":
      return table(node, links);
    case "callout":
      return blocks(node, links)
        .split("\n")
        .map((line, index) => (index === 0 ? `> ${String(node.getAttribute("icon") ?? "")} ${line}`.trimEnd() : line ? `> ${line}` : ">"))
        .join("\n");
    case "details":
    case "detailsContent":
    case "columns":
    case "column":
      return blocks(node, links);
    case "detailsSummary":
      return `**${inline(node, links)}**`;
    case "image":
      return `![${String(node.getAttribute("alt") ?? "")}](${links.file(String(node.getAttribute("src") ?? ""))})`;
    case "bookmark":
    case "embed":
      return String(node.getAttribute("url") ?? "");
    case "attachment": {
      const url = String(node.getAttribute("url") ?? "");
      return `[${String(node.getAttribute("name") ?? "File")}](${links.file(url)})`;
    }
    case "pageRef": {
      const target = links.page(String(node.getAttribute("pageId")));
      return target ? `[${target.title}](${target.href})` : "";
    }
    default:
      return inline(node, links);
  }
}

function blocks(node: Y.XmlElement | Y.XmlFragment, links: MarkdownLinks): string {
  const out: string[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement) {
      const text = block(child, links);
      if (text.trim() !== "") out.push(text);
    }
  }
  return out.join("\n\n");
}

export function bodyToMarkdown(doc: Y.Doc, links: MarkdownLinks): string {
  return blocks(doc.getXmlFragment(BODY_FIELD), links);
}
