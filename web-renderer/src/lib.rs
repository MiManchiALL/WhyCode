use std::collections::HashSet;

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
    let base = export_head(&mut cx, result, &nodes, page, max_url)?;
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

// Only direct children of <head> can offer an alternative. The host owns same-page validation.
fn export_head<'a>(
    cx: &mut FunctionContext<'a>,
    result: Handle<'a, JsObject>,
    nodes: &[Node],
    page: Url,
    max_url: usize,
) -> NeonResult<Url> {
    let alternates = cx.empty_array();
    result.set(cx, "alternates", alternates)?;
    let mut end = 0;
    let mut i = 0;
    let mut count = 0;
    let mut base = None;
    let mut has_title = false;
    while i < nodes.len() {
        let Node::Tag(tag) = &nodes[i] else {
            i += 1;
            continue;
        };
        if tag.name() == "body" {
            break;
        }
        if end == 0 && matches!(tag.name(), "html" | "head") {
            if tag.name() == "head" {
                end = tag.children.end;
            }
            i += 1;
            continue;
        }
        if tag.name() == "title" && !has_title {
            if let Some(Node::Text(title)) = nodes
                .get(tag.children.start)
                .filter(|_| !tag.children.is_empty())
            {
                let text = cx.string(title);
                result.set(cx, "title", text)?;
                has_title = true;
            }
        } else if i < end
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
        if end > 0 && i >= end {
            break;
        }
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

#[derive(Default)]
struct Controls<'a> {
    panels: HashSet<&'a str>,
    tabs: HashSet<&'a str>,
}

impl<'a> Controls<'a> {
    fn hides(&self, tag: &Element) -> bool {
        // The Reachable selection already drops inert templates and keeps declarative shadow roots.
        tag.name() != "template" && select::is_hidden(tag, Hidden::Drop) && !self.reveals(tag)
    }

    fn reveals(&self, tag: &Element) -> bool {
        tag.attr("id").is_some_and(|id| self.panels.contains(id))
            || (tag.attr("role") == Some("tabpanel")
                && tag.attr("aria-labelledby").is_some_and(|ids| {
                    ids.split_ascii_whitespace()
                        .any(|id| self.tabs.contains(id))
                }))
    }

    fn register(&mut self, tag: &'a Element) {
        if tag.has_attr("disabled") {
            return;
        }
        let role = tag.attr("role");
        if role == Some("tab")
            && let Some(id) = tag.attr("id")
        {
            self.tabs.insert(id);
        }
        if tag.name() == "button"
            || matches!(role, Some("button" | "tab"))
            || tag.has_attr("aria-expanded")
        {
            self.panels.extend(
                tag.attr("aria-controls")
                    .into_iter()
                    .flat_map(str::split_ascii_whitespace),
            );
        }
    }
}

fn filter_page(nodes: &mut [Node], dropped: &mut [bool], page: &Url, max_url: usize) {
    // An enabled control can follow its panel. Never grant reachability from a hidden subtree.
    let mut controls = Controls::default();
    let mut skip_until = 0;
    let mut content_end = 0;
    for (i, node) in nodes.iter().enumerate() {
        let Node::Tag(tag) = node else { continue };
        if i < skip_until {
            continue;
        }
        if matches!(tag.name(), "main" | "article") || tag.attr("role") == Some("main") {
            content_end = content_end.max(tag.children.end);
        }
        let navigation =
            i >= content_end && (tag.name() == "nav" || tag.attr("role") == Some("navigation"));
        let button = tag.name() == "button"
            && tag.attr("role") != Some("tab")
            && !tag.has_attr("aria-controls");
        if dropped[i]
            || navigation
            || button
            || matches!(
                tag.name(),
                "input" | "iframe" | "object" | "textarea" | "select"
            )
        {
            dropped[i] = true;
            skip_until = tag.children.end;
        } else if controls.hides(tag) {
            skip_until = tag.children.end;
        } else {
            controls.register(tag);
        }
    }
    for (i, node) in nodes.iter().enumerate() {
        if let Node::Tag(tag) = node {
            dropped[i] |= controls.hides(tag);
        }
    }
    for (i, node) in nodes.iter_mut().enumerate() {
        if let Node::Tag(tag) = node
            && !dropped[i]
            && tag.name() == "a"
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
