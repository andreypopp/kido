.PHONY: typecheck test test-dashboard build install dashboard dashboard-deps
DASHBOARD_NESTED_TESTS := 'dashboard-services/**/*.test.ts' 'tools/**/*.test.ts'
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
	node --test --test-timeout=60000 *.test.ts $(DASHBOARD_NESTED_TESTS)

test-dashboard: dashboard-deps
	../ui/node_modules/.bin/tsc -p dashboard
	node --test --test-timeout=60000 dashboard-*.test.ts $(DASHBOARD_NESTED_TESTS)

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

dashboard-deps: node_modules/.package-lock.json
	$(MAKE) -C ../ui node_modules/.package-lock.json

dashboard: dashboard-deps
	node dashboard/build.mjs ../../build/koapp/share/koapp-dashboard

build: dashboard-deps
	rm -rf "$(OUT)/share/koapp" "$(OUT)/bin/koapp"
	mkdir -p "$(OUT)/bin" "$(APP)/bin" "$(APP)/examples" "$(APP)/tools" "$(APP)/dashboard" "$(APP)/dashboard-services"
	$(MAKE) -C ../.. broker OS=$(OS) CPU=$(CPU)
	cp ../../build/koapp/$(OS)/$(if $(filter arm64,$(CPU)),aarch64,x86_64)/koapp-broker "$(APP)/bin"
	node dashboard/build.mjs "$(APP)/dashboard"
	rm "$(APP)/dashboard/node-path"
	cp dashboard/document.ts "$(APP)/dashboard"
	cp ../index.ts ../document.ts ../ko-api.d.ts ../package.json ../theme.css "$(OUT)/share/koapp"
	cp $(filter-out %.test.ts app-fixture.ts capture-overlay.ts,$(wildcard *.ts)) start.cjs base.css README.md package.json package-lock.json "$(APP)"
	cp $(filter-out %.test.ts tools/table-schema-cases.ts,$(wildcard tools/*.ts)) "$(APP)/tools"
	cp $(filter-out %.test.ts,$(wildcard dashboard-services/*.ts)) "$(APP)/dashboard-services"
	cp bin/koapp "$(APP)/bin"
	cp -R examples/shelf examples/notes "$(APP)/examples"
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
