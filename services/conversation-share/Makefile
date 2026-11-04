VERSION ?= 0.1.0
DIST ?= dist

.PHONY: test build release
test:
	go test -race ./...
	go vet ./...

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o $(DIST)/paseo-conversation-share ./cmd/paseo-conversation-share

release:
	mkdir -p $(DIST)
	@set -eu; for target in linux/amd64 linux/arm64 darwin/arm64; do \
		os=$${target%/*}; arch=$${target#*/}; \
		out="$(DIST)/paseo-conversation-share-$${os}-$${arch}"; \
		mkdir -p "$$out"; \
		CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -trimpath -ldflags "-s -w -X main.version=$(VERSION)" -o "$$out/paseo-conversation-share" ./cmd/paseo-conversation-share; \
		cp README.md "$$out/README.md"; \
		tar -czf "$$out.tar.gz" -C "$$out" paseo-conversation-share README.md; \
	done
