//go:build !linux

package server

import (
	"os"
	"time"
)

func fileOwnerIDs(info os.FileInfo) (uid, gid int) { return 0, 0 }

func fileModeBits(info os.FileInfo) uint32 { return uint32(info.Mode().Perm()) }

func fileCTime(info os.FileInfo) time.Time { return info.ModTime() }

func diskUsage(path string) (total, free, used uint64, usedPercent float64) {
	return 0, 0, 0, 0
}

func kernelRelease() string { return "" }
