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

      dotnet = pkgs.dotnet-sdk_10;

      # Godot 4.8 .NET: nixpkgs ma tylko 4.7.2, więc oficjalna binarka z GitHuba. Biblioteki ładowane
      # przez dlopen (okno, Vulkan, dźwięk, czcionki) idą w LD_LIBRARY_PATH wrappera, a GodotSharp
      # szuka runtime'u .NET 10 w DOTNET_ROOT. Komenda zostaje godot-mono.
      godotVersion = "4.8-stable";
      godotRuntimeLibs = with pkgs; [
        alsa-lib
        dbus
        fontconfig
        libGL
        libdecor
        libpulseaudio
        libX11
        libXcursor
        libXext
        libXi
        libXinerama
        libXrandr
        libXrender
        libxkbcommon
        speechd-minimal
        udev
        vulkan-loader
        wayland
      ];
      godot-mono = pkgs.stdenv.mkDerivation {
        pname = "godot-mono-bin";
        version = godotVersion;
        src = pkgs.fetchzip {
          url = "https://github.com/godotengine/godot/releases/download/${godotVersion}/Godot_v${godotVersion}_mono_linux_x86_64.zip";
          hash = "sha256-b0gfyxWOXsbzJVXk7xQYn8rRi8cOR1zY9fugsdEnmxI=";
        };
        nativeBuildInputs = with pkgs; [ autoPatchelfHook makeWrapper ];
        buildInputs = with pkgs; [ stdenv.cc.cc.lib dbus udev ];
        dontBuild = true;
        installPhase = ''
          runHook preInstall
          mkdir -p $out/libexec/godot $out/bin
          cp -r . $out/libexec/godot/
          makeWrapper $out/libexec/godot/Godot_v${godotVersion}_mono_linux.x86_64 $out/bin/godot-mono \
            --prefix LD_LIBRARY_PATH : ${pkgs.lib.makeLibraryPath godotRuntimeLibs} \
            --set DOTNET_ROOT ${dotnet}/share/dotnet \
            --prefix PATH : ${dotnet}/bin
          runHook postInstall
        '';
      };

      # Tint (kompilator WGSL z Dawna) do build:godot: WGSL → SPIR-V wprost. Naga odrzuca wskaźniki do storage
      # w parametrach funkcji (kernele MPM, patrz TODO.md), a Tint je przyjmuje i jest tym samym kompilatorem co
      # Dawn w testach. Nixpkgs go nie ma; CLI z eliemichel/dawn-prebuilt (tag chromium/7213).
      tint = pkgs.stdenv.mkDerivation {
        pname = "tint-bin";
        version = "7213";
        src = pkgs.fetchzip {
          url = "https://github.com/eliemichel/dawn-prebuilt/releases/download/tint%2F7213/Tint-7213-linux-x64-Release.zip";
          hash = "sha256-NTX2HqaLI6ybNX1dT5fvViIjLTthQDMLXvSKbbIWBcY=";
        };
        nativeBuildInputs = [ pkgs.autoPatchelfHook ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        dontBuild = true;
        installPhase = ''
          runHook preInstall
          install -Dm755 tint $out/bin/tint
          install -Dm755 tint_info $out/bin/tint_info
          runHook postInstall
        '';
      };
    in {
      packages.${system} = { inherit godot-mono tint; };

      devShells.${system}.default = pkgs.mkShell {
        buildInputs = with pkgs; [
          nodejs
          deno
          bun
          dotnet
          godot-mono
          glslang # build:godot (GLSL z nagi → SPIR-V) i compute Godota (positions.comp, faces.comp)
          tint # build:godot: tylko kernele z helperami ptr<storage, atomic> (TODO.md)
          wgpu-utils # naga: build:godot (WGSL → GLSL, zgodne z Dawnem bit w bit)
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
