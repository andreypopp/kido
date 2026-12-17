.PHONY: typecheck test
typecheck: node_modules/.package-lock.json
	./node_modules/.bin/tsc
	./bin/koapp check testdata/app/page.ts --main testdata/app/main.ts
	./bin/koapp check examples/shelf/page.ts

test: node_modules/.package-lock.json
	node --test --test-timeout=10000 *.test.ts

node_modules/.package-lock.json: package-lock.json package.json
	npm ci --silent
	@touch $@
