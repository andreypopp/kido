.DEFAULT_GOAL := build
OUT ?= ../build/koa
PREFIX ?= $(HOME)/.local
KOAPP := ../webview/app/bin/koapp
SHARED := --ko-shared=PI_CODING_AGENT_DIR,PI_OFFLINE --ko-host-file=koa-sdk.ts

DEPS := node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json ../webview/app/node_modules/.package-lock.json
SHARE := $(OUT)/share/koa

.PHONY: build deps install typecheck lint test check koapp-check prompts schema koapp-schema visual verify measure
typecheck lint prompts schema:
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

build: $(SHARE)/build.json

deps: $(DEPS)

koapp-check: deps
	$(KOAPP) check page/page.ts $(SHARED)

koapp-schema: deps
	@$(KOAPP) schema page/page.ts $(SHARED)

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json

../webview/app/node_modules/.package-lock.json: ../webview/app/package-lock.json ../webview/app/package.json
	$(MAKE) -C ../webview/app node_modules/.package-lock.json

ifneq ($(MAKECMDGOALS),deps)
SOURCES := $(filter-out %.test.ts %-fixture.ts koa-fake-provider.ts,$(wildcard *.ts))
$(SHARE)/build.json: $(SOURCES) $(wildcard page/* page/transcript/*) $(DEPS) koa-shell.sh openapi.json package.json skills/ko/SKILL.md ../webview/document.ts ../webview/index.ts $(wildcard ../webview/ui/* ../webview/app/*.ts) ../webview/theme.css tsconfig.json Makefile
	rm -rf "$(SHARE)"
	$(KOAPP) build page/page.ts --out $(OUT) --name koa $(SHARED)
endif

install: build
	mkdir -p $(PREFIX)/bin $(PREFIX)/share
	cp $(OUT)/bin/koa $(PREFIX)/bin/koa
	rm -rf $(PREFIX)/share/koa.new
	cp -R $(OUT)/share/koa $(PREFIX)/share/koa.new
	rm -rf $(PREFIX)/share/koa.old
	if test -d $(PREFIX)/share/koa; then mv $(PREFIX)/share/koa $(PREFIX)/share/koa.old; fi
	mv $(PREFIX)/share/koa.new $(PREFIX)/share/koa || { if test -d $(PREFIX)/share/koa.old; then mv $(PREFIX)/share/koa.old $(PREFIX)/share/koa; fi; exit 1; }
	rm -rf $(PREFIX)/share/koa.old
