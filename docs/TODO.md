[] quiero que los proyectos no se guarden en memoria, si no que se guarden en el sistema de archivos del contenedor
[] quiero que tambien incluyas una version del cli de tsuki dentro del contenedor, ya que es necesaria para gestionar los paquetes
[] quiero que hagas que a la hora de crear el contenedor, se pueda preconfigurar algunas características de este mismo (experimentos, permisos, etc), y que si por ejemplo restringes a los usuarios tocar los experimentos que no puedan y que esten como mas apagados, y si hacen hover que les aparezca que el administrador ha deshabilitado esa característica
[] quiero que mejores la interfaz desde la que se puede ver la informacion de un contenedor que se encuentra en funcionamiento, con screenshots (se tiene que activar la funcion a la hora de crear el contenedor) y la capacidad de poder ver este mismo en tiempo real sin ser detectado, solo administradores pueden, tambien poder kickear usuarios
[] añade un experimento exclusivo de tsuki workstation que se llame "colaboration tools", este mismo será un nuevo panel al lado del de export, el cual tendra pizarra, kanban, etc, con herramientas para la colaboración en el proyecto
[] quiero que la terminal pueda funcionar en el contenedor, pero que este limitada para evitar posibles formas de escapar de este mismo, que sea uns zsh custom bonita, o algo que encaje con la estética del editor
[] quiero que sustituyas la pantalla de docker con una llamada "images", que te permita manejar las imagenes que tienes descargadas, y que tambien te permita compilarlas tanto para docker como para otros servicios como firecracker, etc
[] quiero que rediseñes el setup inicial, el diálogo de creación de contenedor, y las propiedades de un contenedor ya creado, y quiero que lo rediseñes con la estética de tsuki, pero con una cosa en mente, quiero que cubran mucho mas espacio (obviamente que no cubra todo pero que no sean cuadraditos en un fondo), y que todo este mas espaciado, y claro, no tanto caos
[] quiero que en el setup inicial agregues un sistema y la lógica de los proveedores
[] quiero ver en el ide el cursor de los usuarios en todo momento
[] quiero que crees una sección de ajustes del proyecto en el ide, la cual sea para administrar preferencias del modo de colaboración como que se muestre siempre el cursor, entre otras


# Bugs to fix:
## IDE bugs
[] la sincronización va un poco mal mal (cosas extrañas pasan al testear y crear varios archivos, es como que la sincronización se rompe)
[] no hay sincronización a la hora de activar experimentos
[] terminal no detecta la nueva tsuki-shell
[] el boton de follow no funciona
[] error al tratar de interactuar con git git: git: Error: exit status 128 fatal: not a git repository (or any of the parent directories): .git(GIT_DISCOVERY_ACROSS_FILESYSTEM not set).
[] sigue sin crear los archivos del proyecto
[] sincronizacion inexistente en el panel de teams
[] teams debería ser un experimento activable (falta la sección de los ajustes apra activarlo)
[] los workstations deberían de ser algo incluido en el propio ide, y no ser un experimento (falta borrar las referencias al experimento)
[] pùedes abrir varias veces el mismo archivo
[] al activar el experimento de git, parece ser que la sincronización se rompe completamente


# SOLUTIONS: 
- el boton de follow no funciona

Bug 2 — Follow button no funciona
Archivo: ide/src/components/other/CodeEditor.tsx
Causa raíz A — archivo no abierto:
tsconst targetNode = tabs.find(t => t.name === payload.file)
if (targetNode) openFile(targetNode.fileId)  // ← solo si ya está en tabs
Si B está viendo un archivo que A no tiene abierto, targetNode = undefined y no navega.
Fix: Buscar también en el árbol de archivos si no está en tabs abiertos:
tsconst targetTab = tabs.find(t => t.name === payload.file || t.path === payload.file)
if (targetTab) {
  openFile(targetTab.fileId)
} else {
  const treeNode = tree.find(n => n.type === 'file' && n.name === payload.file)
  if (treeNode) openFile(treeNode.id)
}
Causa raíz B — scroll stale con requestAnimationFrame:
El scroll se aplicaba antes de que React re-renderizara el nuevo tab, afectando al textarea del tab anterior.
Fix: setTimeout(fn, 60) en lugar de requestAnimationFrame para dar tiempo al re-render.
Causa raíz C — cursor:move filtraba solo por nombre:
tsif (!sender || !tab || payload.file !== tab.name) return
Cuando follow abre un archivo nuevo, el filtro por nombre rechazaba los cursores de ese archivo si llegaban antes de que tab.name se actualizara.
Fix: Comparar también por tab.path.