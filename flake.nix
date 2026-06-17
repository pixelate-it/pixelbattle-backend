{
    description = "Development environment for Pixel Battle";

    inputs = {
        nixpkgs.url = "github:nixos/nixpkgs/nixos-26.05";
    };

    outputs = { self, nixpkgs }:
        let
            system = "x86_64-linux";
            pkgs = import nixpkgs {
                system = system;
            };
            bun = pkgs.bun.overrideAttrs(oldAttrs: rec {
                version = "1.3.14";
                src = pkgs.fetchurl {
                    url = "https://github.com/oven-sh/bun/releases/download/bun-v${version}/bun-linux-x64-baseline.zip";
                    hash = "sha256-oGOQiuCLeFLKEJObvcbO7T3avOj7lALc6D1l1zs25sc=";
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
