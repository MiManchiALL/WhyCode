use std::collections::{HashMap, HashSet};

use neon::prelude::*;
use omp_web::{
    Hidden,
    dom::{self, Element, Node},
    embedded, facts, select, strategy, wall, write,
};
use url::Url;

#[neon::main]
fn main(mut cx: ModuleContext) -> NeonResult<()> {
    cx.export_function("render", render)
}

// Called only in the disposable web-page worker. No transport, browser or site callbacks.
fn render(mut cx: FunctionContext) -> JsResult<JsObject> {
    let html = cx.argument::<JsString>(0)?.value(&mut cx);
    let url = cx.argument::<JsString>(1)?.value(&mut cx);
    let max_url = cx.argument::<JsNumber>(2)?.value(&mut cx) as usize;
    let Ok(page) = Url::parse(&url) else {
        return cx.throw_error("Invalid page URL");
    };
    let Ok(mut nodes) = dom::parse(&html) else {
        return cx.throw_error("Invalid HTML input");
    };
    drop(html);
    let result = cx.empty_object();
    let base = export_head(&mut cx, result, &mut nodes, page, max_url)?;
    let mut selection = select::full(&nodes, Hidden::Reachable);
    filter_page(&mut nodes, &mut selection.dropped, &base, max_url);
    let content = write::markdown::write(&nodes, &selection, Some(&base), false);
    let content = recover_embedded(&nodes, &base, content);
    drop(nodes);
    let text = cx.string(content);
    result.set(&mut cx, "text", text)?;
    Ok(result)
}

// Only inspect data scripts on a short shell. Keep visible prose, including brief notices.
fn recover_embedded(nodes: &[Node], base: &Url, content: String) -> String {
    if strategy::longer_than(&content, wall::MIN_RENDERED_CHARS) {
        return content;
    }
    let facts = facts::collect(nodes, base);
    if matches!(
        wall::page(nodes, &facts, &content),
        wall::Verdict::Empty | wall::Verdict::JsShell
    ) && let Some(article) = embedded::extract(nodes, &facts)
    {
        return format!("{}\n\n[页面内嵌数据]\n{article}", content.trim_end());
    }
    content
}

const HEAD_TAGS: &[&str] = &[
    "base", "basefont", "bgsound", "link", "meta", "noframes", "noscript", "script", "style",
    "template", "title",
];

// Only direct children of <head> can offer an alternative. The host owns same-page validation.
fn export_head<'a>(
    cx: &mut FunctionContext<'a>,
    result: Handle<'a, JsObject>,
    nodes: &mut [Node],
    page: Url,
    max_url: usize,
) -> NeonResult<Url> {
    let alternates = cx.empty_array();
    result.set(cx, "alternates", alternates)?;
    let mut head_index = None;
    let mut end = nodes.len();
    let mut i = 0;
    let mut count = 0;
    let mut base = None;
    let mut title = None;
    let mut og_title = None;
    while i < end {
        let tag = match &nodes[i] {
            Node::Text(text) if text.trim().is_empty() => {
                i += 1;
                continue;
            }
            Node::Tag(tag) if head_index.is_none() && matches!(tag.name(), "html" | "head") => {
                if tag.name() == "head" {
                    head_index = Some(i);
                    end = tag.children.end;
                }
                i += 1;
                continue;
            }
            Node::Tag(tag) if HEAD_TAGS.contains(&tag.name()) => tag,
            _ => break,
        };
        if tag.name() == "title"
            && title.is_none()
            && let Some(Node::Text(text)) = nodes[tag.children.clone()].first()
            && !text.trim().is_empty()
        {
            title = Some(text.as_str());
        } else if tag.name() == "meta"
            && og_title.is_none()
            && tag
                .attr("property")
                .or_else(|| tag.attr("name"))
                .is_some_and(|key| key.eq_ignore_ascii_case("og:title"))
        {
            og_title = tag.attr("content").filter(|value| !value.trim().is_empty());
        } else if head_index.is_some()
            && let Some(href) = tag.attr("href")
        {
            if tag.name() == "base" && base.is_none() {
                base = Some(page.join(href).unwrap_or_else(|_| page.clone()));
                let value = cx.string(href);
                result.set(cx, "base", value)?;
            } else if tag.name() == "link"
                && markdown_alternate(tag)
                && href.encode_utf16().count() <= max_url
            {
                let url = cx.string(href);
                alternates.set(cx, count, url)?;
                count += 1;
            }
        }
        i = tag.children.end;
    }
    if let Some(text) = title.or(og_title) {
        let value = cx.string(text);
        result.set(cx, "title", value)?;
    }
    // The tokenizer only closes <head> on an explicit <body>. Its range must
    // stop at the first body content even when both optional tags are omitted.
    if let Some(index) = head_index
        && let Node::Tag(head) = &mut nodes[index]
    {
        head.children.end = i;
    }
    Ok(base.unwrap_or(page))
}

fn markdown_alternate(tag: &Element) -> bool {
    let mime = tag
        .attr("type")
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim();
    (mime.eq_ignore_ascii_case("text/markdown") || mime.eq_ignore_ascii_case("text/x-markdown"))
        && tag.attr("rel").is_some_and(|rel| {
            rel.split_ascii_whitespace()
                .any(|token| token.eq_ignore_ascii_case("alternate"))
        })
}

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
enum Target<'a> {
    Panel(&'a str),
    Tab(&'a str),
}

fn panel_keys(tag: &Element) -> impl Iterator<Item = Target<'_>> {
    let labels = (tag.attr("role") == Some("tabpanel"))
        .then(|| tag.attr("aria-labelledby"))
        .flatten();
    tag.attr("id").map(Target::Panel).into_iter().chain(
        labels
            .into_iter()
            .flat_map(str::split_ascii_whitespace)
            .map(Target::Tab),
    )
}

fn control_targets(tag: &Element) -> impl Iterator<Item = Target<'_>> {
    let role = tag.attr("role");
    let tab = (role == Some("tab")).then(|| tag.attr("id")).flatten();
    let panels = (tag.name() == "button"
        || matches!(role, Some("button" | "tab"))
        || tag.has_attr("aria-expanded"))
    .then(|| tag.attr("aria-controls"))
    .flatten();
    tab.map(Target::Tab).into_iter().chain(
        panels
            .into_iter()
            .flat_map(str::split_ascii_whitespace)
            .map(Target::Panel),
    )
}

// Visit a hidden subtree only once a reachable control opens it. A control
// inside that subtree can in turn open another panel, in either document order.
fn filter_panels(nodes: &[Node], dropped: &mut [bool]) {
    let mut enabled = HashSet::new();
    let mut waiting: HashMap<Target, Vec<usize>> = HashMap::new();
    let mut ranges = vec![0..nodes.len()];
    while let Some(range) = ranges.pop() {
        let mut i = range.start;
        while i < range.end {
            let Node::Tag(tag) = &nodes[i] else {
                i += 1;
                continue;
            };
            let button = tag.name() == "button"
                && tag.attr("role") != Some("tab")
                && !tag.has_attr("aria-controls");
            if dropped[i]
                || button
                || matches!(
                    tag.name(),
                    "input" | "iframe" | "object" | "textarea" | "select"
                )
            {
                dropped[i] = true;
                i = tag.children.end;
                continue;
            }
            // Hidden::Reachable already filtered inert templates and kept shadow roots.
            if tag.name() != "template"
                && select::is_hidden(tag, Hidden::Drop)
                && !panel_keys(tag).any(|key| enabled.contains(&key))
            {
                dropped[i] = true;
                for key in panel_keys(tag) {
                    waiting.entry(key).or_default().push(i);
                }
                i = tag.children.end;
                continue;
            }
            i += 1;
            if tag.has_attr("disabled") {
                continue;
            }
            for key in control_targets(tag) {
                enabled.insert(key);
                let Some(panels) = waiting.remove(&key) else {
                    continue;
                };
                for index in panels {
                    if dropped[index]
                        && let Node::Tag(panel) = &nodes[index]
                    {
                        dropped[index] = false;
                        ranges.push(index..panel.children.end);
                    }
                }
            }
        }
    }
}

fn filter_page(nodes: &mut [Node], dropped: &mut [bool], page: &Url, max_url: usize) {
    filter_panels(nodes, dropped);
    // Navigation can contain active tabs even when we omit the menu itself.
    let mut content_end = 0;
    let mut skip_until = 0;
    for (i, node) in nodes.iter_mut().enumerate() {
        let Node::Tag(tag) = node else { continue };
        if i < skip_until {
            continue;
        }
        if matches!(tag.name(), "main" | "article") || tag.attr("role") == Some("main") {
            content_end = content_end.max(tag.children.end);
        }
        if dropped[i]
            || (i >= content_end && (tag.name() == "nav" || tag.attr("role") == Some("navigation")))
        {
            dropped[i] = true;
            skip_until = tag.children.end;
            continue;
        }
        if tag.name() == "a"
            && let Some(href) = tag.attr("href")
            && (href.is_empty()
                || href.encode_utf16().count() > max_url
                || !page.join(href).is_ok_and(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                        && url.as_str().len() <= max_url
                }))
        {
            // Unwrap the anchor in the preorder arena, keeping its text and all child indices.
            *node = Node::Text(String::new());
        }
    }
}
