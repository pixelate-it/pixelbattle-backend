package models

type UserRole int32

const (
    RoleUser      UserRole = 0
    RoleAcademy   UserRole = 4
    RoleModerator UserRole = 5
    RoleAdmin     UserRole = 6
)

type AuthInfo struct {
    Visible  bool   `bson:"visible" json:"visible"`
    Username string `bson:"username" json:"username"`
    ID       string `bson:"id" json:"id"`
}

type UserConnections struct {
    Discord *AuthInfo `bson:"discord" json:"discord"`
    Google  *AuthInfo `bson:"google" json:"google"`
    Twitch  *AuthInfo `bson:"twitch" json:"twitch"`
    Github  *AuthInfo `bson:"github" json:"github"`
}

type User struct {
    ID          int64           `bson:"_id" json:"id"`
    Email       string          `bson:"email" json:"email"`
    Username    string          `bson:"username" json:"username"`
    Tag         *int64          `bson:"tag" json:"tag"`
    Role        UserRole        `bson:"role" json:"role"`
    Badges      int32           `bson:"badges" json:"badges"`
    Karma       int32           `bson:"karma" json:"karma"`
    Banned      *int64          `bson:"banned" json:"banned"`
    Connections UserConnections `bson:"connections" json:"connections"`
}

func (u *User) IsBanned() bool {
    return u.Banned != nil
}