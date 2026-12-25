.DEFAULT_GOAL := build
DEPS := node_modules/.package-lock.json
.PHONY: deps dev build preview clean shots shots-check shots-install
node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@

deps: $(DEPS)
dev: $(DEPS)
	npm run dev
build: $(DEPS)
	npm run build
preview: build
	npm run preview
clean:
	rm -rf dist .astro
shots:
	shots/run.py
shots-check:
	shots/run.py check
shots-install:
	shots/run.py install
