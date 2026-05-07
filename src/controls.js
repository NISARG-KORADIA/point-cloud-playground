import * as THREE from "three";

// First-person "fly" controller for a full 3D walk-through of the scene.
//   drag            -> look around (yaw/pitch)
//   scroll wheel    -> fly forward / back along the view direction
//   space + drag    -> strafe (pan) in the screen plane
// No orbit target, so motion never slows down near a center point.
export class FlyControls {
  constructor(camera, dom, { radius = 1 } = {}) {
    this.camera = camera;
    this.dom = dom;
    this.lookSpeed = 0.0026;
    this.flyStep = radius * 0.0009;   // per wheel delta unit
    this.panSpeed = radius * 0.0022;  // per pixel
    this.accel = 0.14;        // how fast velocity ramps toward target (ease-in)
    this.targetDecay = 0.86;  // how fast the target fades (ease-out)

    this._euler = new THREE.Euler(0, 0, 0, "YXZ");
    this._vel = new THREE.Vector3();      // current fly velocity
    this._targetVel = new THREE.Vector3(); // wheel pushes this; velocity chases it
    this._spaceHeld = false;
    this._dragging = false;
    this._px = 0;
    this._py = 0;

    this._fwd = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);

    this.syncFromCamera();
    this._bind();
  }

  syncFromCamera() {
    this._euler.setFromQuaternion(this.camera.quaternion, "YXZ");
  }

  setSpeed(mult) {
    this._speedMult = mult;
  }

  _bind() {
    const dom = this.dom;
    dom.addEventListener("pointerdown", (e) => {
      this._dragging = true;
      this._px = e.clientX;
      this._py = e.clientY;
      dom.setPointerCapture(e.pointerId);
    });
    dom.addEventListener("pointerup", (e) => {
      this._dragging = false;
      dom.releasePointerCapture?.(e.pointerId);
    });
    dom.addEventListener("pointermove", (e) => {
      if (!this._dragging) return;
      const dx = e.clientX - this._px;
      const dy = e.clientY - this._py;
      this._px = e.clientX;
      this._py = e.clientY;
      if (this._spaceHeld) {
        // strafe in screen plane
        this._updateBasis();
        this.camera.position
          .addScaledVector(this._right, -dx * this.panSpeed)
          .addScaledVector(this._up, dy * this.panSpeed);
      } else {
        // "grab the world" look: drag moves the scene with the cursor
        // (inverted vs. FPS camera-guiding).
        this._euler.y += dx * this.lookSpeed;
        this._euler.x += dy * this.lookSpeed;
        const lim = Math.PI / 2 - 0.001;
        this._euler.x = Math.max(-lim, Math.min(lim, this._euler.x));
        this.camera.quaternion.setFromEuler(this._euler);
      }
    });
    dom.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this._updateBasis();
        const step = -e.deltaY * this.flyStep * (this._speedMult ?? 1);
        this._targetVel.addScaledVector(this._fwd, step);
      },
      { passive: false }
    );
    addEventListener("keydown", (e) => {
      if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        this._spaceHeld = true;
        this.dom.style.cursor = "move";
      }
    });
    addEventListener("keyup", (e) => {
      if (e.code === "Space") {
        this._spaceHeld = false;
        this.dom.style.cursor = "";
      }
    });
  }

  _updateBasis() {
    this.camera.getWorldDirection(this._fwd);
    this._right.crossVectors(this._fwd, this._up).normalize();
  }

  update() {
    // ease-out: the target fades; ease-in: velocity ramps toward the target.
    this._targetVel.multiplyScalar(this.targetDecay);
    this._vel.lerp(this._targetVel, this.accel);
    if (this._vel.lengthSq() > 1e-12) this.camera.position.add(this._vel);
    else this._vel.set(0, 0, 0);
  }
}
