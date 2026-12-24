.DEFAULT_GOAL := build
OUT ?= ../build/kodiff
PREFIX ?= $(HOME)/.local
KOAPP := ../webview/app/bin/koapp
PLUGIN := --ko-plugin=bundle.ts
WORKER := ../build/kodiff-worker/worker.txt
DEPS := node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json ../webview/app/node_modules/.package-lock.json
SHARE := $(OUT)/share/kodiff
.PHONY: build deps worker install typecheck lint test check page visual
node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@
../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json
../webview/app/node_modules/.package-lock.json: ../webview/app/package-lock.json ../webview/app/package.json
	$(MAKE) -C ../webview/app node_modules/.package-lock.json

deps: $(DEPS)
worker: $(WORKER)
$(WORKER): scripts/worker.ts bundle.ts page/worker.ts $(wildcard page/disabled-*.ts page/empty-*.ts) node_modules/.package-lock.json
	node scripts/worker.ts
typecheck: build
	./scripts/test.sh $@
lint:
	./scripts/test.sh $@
test: build
	./scripts/test.sh test $(FILE)
check: typecheck lint test
page: build
	./scripts/test.sh page $(FILE)
visual: build
	ONLY="$(ONLY)" RECORD="$(RECORD)" ./scripts/test.sh visual
build: $(OUT)/.built

$(OUT)/.built: $(WORKER) $(DEPS) $(filter-out %.test.ts,$(wildcard *.ts)) $(wildcard page/* ../webview/*.ts ../webview/app/*.ts ../webview/app/start.cjs ../webview/ui/*) ../webview/theme.css tsconfig.json scripts/build.ts Makefile
	mkdir -p "$(OUT)"
	rm -rf "$(SHARE)"
	KODIFF_PAGE_META="$(abspath $(OUT))/page-meta.json" $(KOAPP) build page/page.ts --out "$(OUT)" --name kodiff $(PLUGIN)
	node scripts/build.ts "$(OUT)"
	touch $@
install: build
	mkdir -p $(PREFIX)/bin $(PREFIX)/share
	cp $(OUT)/bin/kodiff $(PREFIX)/bin/
	rm -rf $(PREFIX)/share/kodiff.new
	cp -R $(OUT)/share/kodiff $(PREFIX)/share/kodiff.new
	rm -rf $(PREFIX)/share/kodiff.old
	if test -d $(PREFIX)/share/kodiff; then mv $(PREFIX)/share/kodiff $(PREFIX)/share/kodiff.old; fi
	mv $(PREFIX)/share/kodiff.new $(PREFIX)/share/kodiff || { if test -d $(PREFIX)/share/kodiff.old; then mv $(PREFIX)/share/kodiff.old $(PREFIX)/share/kodiff; fi; exit 1; }
	rm -rf $(PREFIX)/share/kodiff.old
