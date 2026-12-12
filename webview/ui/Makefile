.DEFAULT_GOAL := check
OUT := ../../build/webview-ui
.PHONY: typecheck test check catalogue serve
node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@
typecheck: node_modules/.package-lock.json
	node_modules/.bin/tsc -p tsconfig.json
test: node_modules/.package-lock.json
	mkdir -p $(OUT)/test
	node_modules/.bin/esbuild *.test.tsx --bundle --platform=node --format=esm --banner:js='import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' --outdir=$(OUT)/test
	node --test $(OUT)/test/*.js
check: typecheck test
serve: catalogue
	python3 -m http.server 8765 --bind 127.0.0.1 --directory ../../build/koa-visual/catalogue

catalogue: node_modules/.package-lock.json
	mkdir -p ../../build/koa-visual/catalogue
	node_modules/.bin/esbuild catalogue.tsx catalogue-fixture.tsx catalogue.css catalogue.html --loader:.html=copy --bundle --format=esm --jsx=automatic --define:process.env.NODE_ENV='"production"' --outdir=../../build/koa-visual/catalogue
