{
  description = "Dev shell for @salina/engine (Headless WebGPU on NixOS with NVIDIA)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = { self, nixpkgs, ... }@inputs:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };

      # Zbiór bibliotek wymaganych przez wgpu / Dawn / Vulkan i natywne rozszerzenia
      gpuLibs = with pkgs; [
        vulkan-loader
        stdenv.cc.cc.lib  # Czyste dostarczenie libstdc++.so.6 (zastępuje pętlę find)
        libxkbcommon
        wayland
        libX11
        libXcursor
        libXrandr
        libXi
      ];
    in {
      devShells.${system}.default = pkgs.mkShell {
        buildInputs = with pkgs; [
          nodejs
          deno
          bun
          dotnet-sdk_8
          godot-mono
          glslang
          gcc
          vulkan-loader
          vulkan-tools
        ];

        shellHook = ''
          # 1. Podłączenie bibliotek Nix, sterowników NVIDIA z NixOS oraz vulkan-loader
          export LD_LIBRARY_PATH="/run/opengl-driver/lib:${pkgs.lib.makeLibraryPath gpuLibs}:$LD_LIBRARY_PATH"

          # 2. Wskazanie loaderowi Vulkan pliku ICD sterownika NVIDIA na NixOS
          if [ -f "/run/opengl-driver/share/vulkan/icd.d/nvidia_icd.json" ]; then
            export VK_DRIVER_FILES="/run/opengl-driver/share/vulkan/icd.d/nvidia_icd.json"
            export VK_ICD_FILENAMES="/run/opengl-driver/share/vulkan/icd.d/nvidia_icd.json"
          fi

          echo "================================================="
          echo " WebGPU Headless NixOS DevShell ready!"
          echo " Driver NVIDIA (NixOS): /run/opengl-driver/lib"
          echo "================================================="
        '';
      };
    };
}
