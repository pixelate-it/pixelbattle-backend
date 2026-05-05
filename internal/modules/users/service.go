package users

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
	return fmt.Sprintf("user:%d", id)
}

func usernameKey(username string) string {
	return fmt.Sprintf("user:username:%s", username)
}

func (s *Service) cacheUser(user *User) {
	bytes, err := json.Marshal(user)
	if err != nil {
		return
	}

	master := userKey(user.ID)

	s.cache.Set(master, bytes, time.Minute)

	s.cache.Set(usernameKey(user.Username), []byte(master), time.Minute)
}

func (s *Service) GetByID(ctx context.Context, id int64) (*User, error) {
	key := userKey(id)

	if raw, ok := s.cache.Get(key); ok {
		var user User
		if err := json.Unmarshal(raw, &user); err == nil {
			return &user, nil
		}
	}

	user, err := s.repo.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}

	s.cacheUser(user)

	return user, nil
}

func (s *Service) GetByUsername(ctx context.Context, username string) (*User, error) {
	key := usernameKey(username)

	if data, ok := s.cache.Get(key); ok {
		masterKey := string(data)

		if raw, ok := s.cache.Get(masterKey); ok {
			var user User
			if err := json.Unmarshal(raw, &user); err == nil {
				return &user, nil
			}
		}
	}

	user, err := s.repo.FindByUsername(ctx, username)
	if err != nil {
		return nil, err
	}

	s.cacheUser(user)

	return user, nil
}

func (s *Service) Update(ctx context.Context, user *User) error {
	err := s.repo.Update(ctx, user)
	if err != nil {
		return err
	}

	s.cache.Delete(userKey(user.ID))
	s.cache.Delete(usernameKey(user.Username))

	return nil
}

func (s *Service) CanPlacePixel(ctx context.Context, userID int64) (bool, error) {
	user, err := s.GetByID(ctx, userID)
	if err != nil {
		return false, err
	}

	if user.IsBanned() {
		return false, nil
	}

	return true, nil
}