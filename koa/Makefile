.DEFAULT_GOAL := build
OUT ?= ../build/koa
PREFIX ?= $(HOME)/.local
KOA_SRC := $(filter-out %.test.ts %-fixture.ts koa-fake-provider.ts,$(wildcard *.ts)) koa-shell.sh package.json
KOA_ESBUILD = node_modules/.bin/esbuild page/page.ts page/page.css page/page.html --loader:.html=copy --bundle --format=esm --platform=browser --target=safari26 --alias:react=../webview/ui/node_modules/react --alias:react-dom=../webview/ui/node_modules/react-dom --jsx=automatic --define:process.env.NODE_ENV='"production"' --outdir=$(OUT)/share/koa/koa

.PHONY: build watch install typecheck lint test check prompts visual verify
typecheck lint prompts:
	./scripts/test.sh $@

test:
	./scripts/test.sh test $(FILE)

check: typecheck lint test

visual: build
	$(MAKE) -C ../webview/ui catalogue
	env ONLY="$(ONLY)" RECORD="$(RECORD)" ./scripts/test.sh visual

verify: check visual

build: $(OUT)/bin/koa $(OUT)/share/koa/koa/page.js
	rm -rf $(OUT)/share/koa/webview
	mkdir -p $(OUT)/share/koa/webview
	cp ../webview/index.ts ../webview/ko-api.d.ts ../webview/package.json $(OUT)/share/koa/webview/

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json

$(OUT)/bin/koa: bin/koa
	mkdir -p $(OUT)/bin
	cp bin/koa $@

$(OUT)/share/koa/koa/page.js: $(wildcard page/* page/transcript/* skills/*/*) $(KOA_SRC) node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json $(wildcard ../webview/ui/*) ../webview/theme.css
	rm -rf $(OUT)/share/koa/koa
	mkdir -p $(OUT)/share/koa/koa
	$(KOA_ESBUILD)
	node_modules/.bin/esbuild page/find.ts --bundle --platform=node --format=esm --outfile=$(OUT)/share/koa/koa/page/find.ts
	cp $(KOA_SRC) $(OUT)/share/koa/koa/
	cp -R skills $(OUT)/share/koa/koa/skills

watch: build
	$(KOA_ESBUILD) --watch

install: build
	mkdir -p $(PREFIX)/bin $(PREFIX)/share
	cp $(OUT)/bin/koa $(PREFIX)/bin/koa
	rm -rf $(PREFIX)/share/koa.new
	cp -R $(OUT)/share/koa $(PREFIX)/share/koa.new
	rm -rf $(PREFIX)/share/koa.old
	if test -d $(PREFIX)/share/koa; then mv $(PREFIX)/share/koa $(PREFIX)/share/koa.old; fi
	mv $(PREFIX)/share/koa.new $(PREFIX)/share/koa || { if test -d $(PREFIX)/share/koa.old; then mv $(PREFIX)/share/koa.old $(PREFIX)/share/koa; fi; exit 1; }
	rm -rf $(PREFIX)/share/koa.old
