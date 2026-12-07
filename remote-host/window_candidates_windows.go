package main

import (
	"cmp"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
)

type windowState int

const (
	foregroundWindow windowState = iota
	visibleWindow
	minimizedWindow
	hiddenWindow
)

type windowCandidate struct {
	windowInfo
	state windowState
	app   string
	match int
}

const unrelated = 2

func rankWindowCandidates(items []windowCandidate, query string) {
	wanted := strings.ToLower(strings.TrimSpace(query))
	for i := range items {
		item := &items[i]
		_, file := filepath.Split(item.executable)
		item.app = file
		if strings.EqualFold(filepath.Ext(file), ".exe") {
			item.app = file[:len(file)-4]
		}
		key := strings.ToLower(item.app)
		switch {
		case wanted != "" && (key == wanted || strings.EqualFold(file, wanted)):
			item.match = 0
		case wanted == "" || strings.Contains(key, wanted) || strings.Contains(strings.ToLower(item.title), wanted):
			item.match = 1
		default:
			item.match = unrelated
		}
	}
	slices.SortStableFunc(items, func(a, b windowCandidate) int {
		return cmp.Or(cmp.Compare(a.match, b.match), cmp.Compare(a.state, b.state))
	})
}

func formatWindowCandidates(items []windowCandidate, query string, pathConflict bool) string {
	rankWindowCandidates(items, query)
	// 先按相关性分配名额，再按应用展示。远端只传回入选窗口。
	groups := make(map[string][]*windowCandidate)
	var order []string
	var selected []*windowCandidate
	for i := range items {
		item := &items[i]
		key := strings.ToLower(item.app)
		if key == "" {
			key = item.id()
		}
		group := groups[key]
		if item.match == unrelated && len(group) >= 3 {
			continue
		}
		if len(group) == 0 {
			order = append(order, key)
		}
		groups[key] = append(group, item)
		selected = append(selected, item)
		if len(selected) == 24 {
			break
		}
	}

	var lines []string
	states := [...]string{"前台", "已显示", "最小化", "隐藏"}
	for _, key := range order {
		group := groups[key]
		if group[0].app != "" {
			lines = append(lines, group[0].app)
		}
		for _, item := range group {
			showPath := pathConflict || slices.ContainsFunc(selected, func(other *windowCandidate) bool {
				return strings.EqualFold(item.title, other.title) && !sameExecutable(item.executable, other.executable)
			})
			path := ""
			if showPath && item.executable != "" {
				path = "；" + item.executable
			}
			title := strings.Join(strings.Fields(item.title), " ")
			if chars := []rune(title); len(chars) > 80 {
				title = string(chars[:47]) + "…" + string(chars[len(chars)-32:])
			}
			lines = append(lines, fmt.Sprintf("  %s [window_id=%q%s；%s；%d×%d]", title, item.id(), path, states[item.state], item.width, item.height))
		}
	}
	if omitted := len(items) - len(selected); omitted > 0 {
		lines = append(lines, fmt.Sprintf("另有 %d 个窗口未列出", omitted))
	}
	return strings.Join(lines, "\n")
}
