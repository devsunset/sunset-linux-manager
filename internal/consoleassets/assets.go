// Package consoleassets holds the built React console, embedded into the
// single binary. scripts/build.sh copies apps/console/dist into dist/
// before `go build`; the committed placeholder keeps `go build` working
// on a fresh checkout before the console has been built.
package consoleassets

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var embedded embed.FS

// FS returns the console static files rooted at dist/.
func FS() fs.FS {
	sub, err := fs.Sub(embedded, "dist")
	if err != nil {
		panic(err)
	}
	return sub
}
