package tags

import (
	"context"
	"fmt"
	"time"

	"github.com/goccy/go-json"
	"github.com/pixelate-it/pixelbattle-backend/internal/cache"
)

type Service struct {
	repo  *Repository
	cache *cache.Cache
}

func NewService(r *Repository, c *cache.Cache) *Service {
	return &Service{
		repo:  r,
		cache: c,
	}
}

func userKey(id int64) string {
	return fmt.Sprintf("tag:%d", id)
}

func (s *Service) cacheTag(user *Tag) {
	bytes, err := json.Marshal(user)
	if err != nil {
		return
	}

	master := userKey(user.ID)

	s.cache.Set(master, bytes, time.Minute)
}

func (s *Service) GetByID(ctx context.Context, id int64) (*Tag, error) {
	key := userKey(id)

	if raw, ok := s.cache.Get(key); ok {
		var user Tag
		if err := json.Unmarshal(raw, &user); err == nil {
			return &user, nil
		}
	}

	user, err := s.repo.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}

	s.cacheTag(user)

	return user, nil
}

func (s *Service) Update(ctx context.Context, tag *Tag) error {
	err := s.repo.Update(ctx, tag)
	if err != nil {
		return err
	}

	s.cache.Delete(userKey(tag.ID))

	return nil
}