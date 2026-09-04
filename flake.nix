{
    description = "Development environment for Pixel Battle";

    inputs = {
        nixpkgs.url = "github:nixos/nixpkgs/nixos-26.05";
    };

    outputs = { self, nixpkgs }:
        let
            system = "x86_64-linux";
            pkgs = import nixpkgs {
                inherit system;
            };
            bun = pkgs.bun.overrideAttrs(oldAttrs: rec {
                version = "1.4.1";
                src = pkgs.fetchurl {
                    url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64.zip";
                    hash = "sha256-dMHDvufNmYUAyPlpzYlyNVrGoHIH6Uo57s4ZmbVv+r8=";
                };
            });

            libs = with pkgs; [
                stdenv.cc.cc.lib
            ];
        in
        {
            devShells.${system}.default = pkgs.mkShell {
                packages = [ bun ];

                buildInputs = libs;

                shellHook = ''
                    export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath libs}:$LD_LIBRARY_PATH"
                '';
            };
        };
}
