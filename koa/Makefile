.DEFAULT_GOAL := build
OUT ?= ../build/koa
PREFIX ?= $(HOME)/.local
KOAPP = ../webview/app/bin/koapp build page/page.ts --main koa-main.ts --html page/page.html --tsconfig page/tsconfig.json --node-path ../webview/ui/node_modules --out $(OUT) --name koa

DEPS := node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json ../webview/app/node_modules/.package-lock.json
SHARE := $(OUT)/share/koa
SUPPORT := $(addprefix $(SHARE)/,koa-shell.sh package.json koa-resume.ts koa-session-dir.ts)
SOURCES := $(filter-out koa.ts %.test.ts %-fixture.ts koa-fake-provider.ts,$(wildcard *.ts))

.PHONY: build watch install typecheck lint test check prompts visual verify measure
typecheck lint prompts:
	./scripts/test.sh $@

test:
	./scripts/test.sh test $(FILE)

measure:
	./scripts/test.sh measure

check: typecheck lint test

visual: build
	$(MAKE) -C ../webview/ui catalogue
	env ONLY="$(ONLY)" RECORD="$(RECORD)" ./scripts/test.sh visual

verify: check visual

build: $(SHARE)/build.json $(SUPPORT) $(SHARE)/skills

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json

../webview/app/node_modules/.package-lock.json: ../webview/app/package-lock.json ../webview/app/package.json
	$(MAKE) -C ../webview/app node_modules/.package-lock.json

$(SHARE)/build.json: $(SOURCES) $(wildcard page/* page/transcript/*) $(DEPS) ../webview/document.ts ../webview/index.ts $(wildcard ../webview/ui/* ../webview/app/*.ts) ../webview/theme.css tsconfig.json Makefile
	$(KOAPP)

$(SUPPORT): $(SHARE)/%: %
	mkdir -p $(@D)
	cp $< $@.tmp
	mv $@.tmp $@

$(SHARE)/skills: skills $(wildcard skills/* skills/*/*)
	mkdir -p $(@D)
	rm -rf $@.tmp
	cp -R skills $@.tmp
	rm -rf $@
	mv $@.tmp $@
	touch $@

watch: $(DEPS) $(SUPPORT) $(SHARE)/skills
	$(KOAPP) --watch

install: build
	mkdir -p $(PREFIX)/bin $(PREFIX)/share
	cp $(OUT)/bin/koa $(PREFIX)/bin/koa
	rm -rf $(PREFIX)/share/koa.new
	cp -R $(OUT)/share/koa $(PREFIX)/share/koa.new
	rm -rf $(PREFIX)/share/koa.old
	if test -d $(PREFIX)/share/koa; then mv $(PREFIX)/share/koa $(PREFIX)/share/koa.old; fi
	mv $(PREFIX)/share/koa.new $(PREFIX)/share/koa || { if test -d $(PREFIX)/share/koa.old; then mv $(PREFIX)/share/koa.old $(PREFIX)/share/koa; fi; exit 1; }
	rm -rf $(PREFIX)/share/koa.old
