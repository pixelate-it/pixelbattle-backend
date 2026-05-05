package cache

import (
	"time"

	"github.com/coocood/freecache"
)

type Cache struct {
	c *freecache.Cache
}

func New(size int) *Cache {
	return &Cache{
		c: freecache.NewCache(size),
	}
}

func (c *Cache) Set(key string, value []byte, ttl time.Duration) {
	c.c.Set([]byte(key), value, int(ttl.Seconds()))
}

func (c *Cache) Get(key string) ([]byte, bool) {
	val, err := c.c.Get([]byte(key))

	if err != nil {
		return nil, false
	}

	return val, true
}

func (c *Cache) Delete(key string) {
	c.c.Del([]byte(key))
}