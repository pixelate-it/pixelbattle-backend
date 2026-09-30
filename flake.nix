{
    description = "Development environment for Pixel Battle";

    inputs = {
        nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
    };

    outputs = { self, nixpkgs }:
        let
            system = "x86_64-linux";
            pkgs = import nixpkgs {
                inherit system;
            };

            libs = with pkgs; [
                stdenv.cc.cc.lib
            ];
        in
        {
            devShells.${system}.default = pkgs.mkShell {
                packages = [ pkgs.bun ];

                buildInputs = libs;

                shellHook = ''
                    export LD_LIBRARY_PATH="${pkgs.lib.makeLibraryPath libs}:$LD_LIBRARY_PATH"
                '';
            };
        };
}
