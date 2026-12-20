.DEFAULT_GOAL := build
OUT ?= ../build/kodiff
PREFIX ?= $(HOME)/.local
.PHONY: build install typecheck lint test check page visual
node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@
../webview/ui/node_modules/.package-lock.json: ../webview/ui/package-lock.json ../webview/ui/package.json
	$(MAKE) -C ../webview/ui node_modules/.package-lock.json

typecheck lint:
	./scripts/test.sh $@
test: build
	./scripts/test.sh test $(FILE)
check: typecheck lint test
page: build
	./scripts/test.sh page $(FILE)
visual: build
	ONLY="$(ONLY)" RECORD="$(RECORD)" ./scripts/test.sh visual
build: $(OUT)/.built

$(OUT)/.built: $(wildcard page/* *.ts scripts/* testdata/*) bin/kodiff ../webview/index.ts ../webview/theme.css ../webview/editor-float.ts ../webview/app/path.ts node_modules/.package-lock.json ../webview/ui/node_modules/.package-lock.json $(wildcard ../webview/ui/*) Makefile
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
