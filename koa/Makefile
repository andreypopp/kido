.DEFAULT_GOAL := build
OUT ?= ../build/koa
PREFIX ?= $(HOME)/.local
KOAPP := ../webview/app/bin/koapp
NAME := $(shell sed -n 's/^  "name": "\(.*\)",$$/\1/p' package.json)
# koa imports no module of the memory, and koapp cannot resolve it: the package has no main entry.
EXTERNAL := $(shell sed -n '/^  "dependencies"/,/}/{/"pi-observational-memory"/!s/^    "\(.*\)": .*/--ko-external=\1/p;}' package.json)
SHARED := --ko-shared=XDG_CONFIG_HOME,XDG_STATE_HOME,XDG_CACHE_HOME,HOME,PI_OFFLINE --ko-host-file=koa-sdk.ts --ko-host-file=koa-supervise.ts

DEPS := node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json ../webview/app/node_modules/.package-lock.json
SHARE := $(OUT)/share/$(NAME)
PACKAGES := $(OUT)/node_modules

.PHONY: build deps run-flags install typecheck lint test check koapp-check prompts schema koapp-schema visual verify measure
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

build: $(SHARE)/build.json $(PACKAGES)/.package-lock.json

$(PACKAGES)/.package-lock.json: package-lock.json scripts/packages.ts node_modules/.package-lock.json
	node scripts/packages.ts $(PACKAGES)
	@touch $@

deps: $(DEPS)

run-flags:
	@echo $(EXTERNAL)

koapp-check: deps
	$(KOAPP) check page/page.ts $(SHARED) $(EXTERNAL)

koapp-schema: deps
	@$(KOAPP) schema page/page.ts $(SHARED) $(EXTERNAL)

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --allow-git=root --silent
	@touch $@

../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json

../webview/app/node_modules/.package-lock.json: ../webview/app/package-lock.json ../webview/app/package.json
	$(MAKE) -C ../webview/app node_modules/.package-lock.json

ifneq ($(MAKECMDGOALS),deps)
SOURCES := $(filter-out %.test.ts %-fixture.ts koa-fake-provider.ts,$(wildcard *.ts))
$(SHARE)/build.json: $(SOURCES) $(wildcard page/* page/transcript/*) $(DEPS) koa-shell.sh openapi.json package.json scripts/ship.ts $(shell find extension skills -type f) ../webview/document.ts ../webview/index.ts $(wildcard ../webview/ui/* ../webview/app/*.ts ../webview/app/start.cjs) $(filter-out %.test.ts,$(wildcard ../webview/app/tools/*.ts)) ../webview/theme.css tsconfig.json Makefile
	rm -rf "$(SHARE)"
	$(KOAPP) build page/page.ts --out $(OUT) --name $(NAME) --ko-command=install,remove,update,list,import --ko-own-flag=isolated $(SHARED) $(EXTERNAL)
	node scripts/ship.ts "$(SHARE)"
endif

install: build
	node scripts/install.ts $(OUT) $(PREFIX)
