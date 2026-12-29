.PHONY: typecheck test build install dashboard
OUT ?= ../../build/koapp
PREFIX ?= $(HOME)/.local
OS ?= $(shell node -p process.platform)
CPU ?= $(shell node -p process.arch)
APP := $(OUT)/share/koapp/app
typecheck: node_modules/.package-lock.json
	./node_modules/.bin/tsc
	./bin/koapp check testdata/app/page.ts
	./bin/koapp check examples/shelf/page.ts

test: node_modules/.package-lock.json
	node --test --test-timeout=10000 *.test.ts 'dashboard-services/**/*.test.ts' 'tools/**/*.test.ts'

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

dashboard: node_modules/.package-lock.json
	$(MAKE) -C ../ui node_modules/.package-lock.json
	node dashboard/build.mjs ../../build/koapp/share/koapp-dashboard

build:
	rm -rf "$(OUT)/share/koapp" "$(OUT)/bin/koapp"
	mkdir -p "$(OUT)/bin" "$(APP)/bin" "$(APP)/examples"
	cp ../index.ts ../document.ts ../ko-api.d.ts ../package.json ../theme.css "$(OUT)/share/koapp"
	cp $(filter-out %.test.ts app-fixture.ts capture-overlay.ts dashboard-host.ts,$(wildcard *.ts)) start.cjs README.md package.json package-lock.json "$(APP)"
	cp bin/koapp "$(APP)/bin"
	cp -R examples/shelf "$(APP)/examples"
	cd "$(APP)" && npm ci --silent --ignore-scripts --include=dev --os=$(OS) --cpu=$(CPU)
	ln -s ../share/koapp/app/bin/koapp "$(OUT)/bin/koapp"

install: build
	mkdir -p "$(PREFIX)/bin" "$(PREFIX)/share"
	rm -rf "$(PREFIX)/share/koapp.new"
	cp -R "$(OUT)/share/koapp" "$(PREFIX)/share/koapp.new"
	rm -rf "$(PREFIX)/share/koapp.old"
	if test -d "$(PREFIX)/share/koapp"; then mv "$(PREFIX)/share/koapp" "$(PREFIX)/share/koapp.old"; fi
	mv "$(PREFIX)/share/koapp.new" "$(PREFIX)/share/koapp" || { if test -d "$(PREFIX)/share/koapp.old"; then mv "$(PREFIX)/share/koapp.old" "$(PREFIX)/share/koapp"; fi; exit 1; }
	rm -rf "$(PREFIX)/share/koapp.old"
	ln -sf ../share/koapp/app/bin/koapp "$(PREFIX)/bin/koapp"
